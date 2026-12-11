"""Create the private state directory before opening databases or key files."""
import os
from pathlib import Path


def ensure_private_dir(path: Path):
    if os.name == "nt":
        _ensure_windows_private_dir(path)
        return
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.stat().st_mode & 0o077:
        raise ValueError(f"请为 tabanvil 指定私有目录（权限 0700）：{path}")


def _ensure_windows_private_dir(path: Path):
    import pywintypes
    import win32api
    import win32con
    import win32file
    import win32security as security
    import winerror

    token = security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        user, _ = security.GetTokenInformation(token, security.TokenUser)
    finally:
        token.Close()
    sid = security.ConvertSidToStringSid(user)
    attributes = pywintypes.SECURITY_ATTRIBUTES()
    # Protected DACL; files and subdirectories inherit full control for the user.
    attributes.SECURITY_DESCRIPTOR = security.ConvertStringSecurityDescriptorToSecurityDescriptor(
        f"O:{sid}D:P(A;OICI;FA;;;{sid})", security.SDDL_REVISION_1
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        win32file.CreateDirectory(str(path), attributes)
    except pywintypes.error as exc:
        if exc.winerror != winerror.ERROR_ALREADY_EXISTS or not path.is_dir():
            raise OSError(f"无法创建 Windows 私有目录 {path}：{exc.strerror}") from exc

    info = security.GetNamedSecurityInfo(
        str(path), security.SE_FILE_OBJECT, security.OWNER_SECURITY_INFORMATION | security.DACL_SECURITY_INFORMATION
    )
    trusted = {sid, "S-1-5-18", "S-1-5-32-544"}  # Current user, SYSTEM, Administrators.
    acl = info.GetSecurityDescriptorDacl()
    private = security.ConvertSidToStringSid(info.GetSecurityDescriptorOwner()) in trusted and acl is not None
    if private:
        for i in range(acl.GetAceCount()):
            ace = acl.GetAce(i)
            if ace[0][0] == security.ACCESS_DENIED_ACE_TYPE:
                continue
            if ace[0][0] != security.ACCESS_ALLOWED_ACE_TYPE or security.ConvertSidToStringSid(ace[-1]) not in trusted:
                private = False
                break
    if not private:
        raise ValueError(f"请为 tabanvil 指定私有目录（Windows ACL 仅授权当前用户、SYSTEM 和管理员）：{path}")
