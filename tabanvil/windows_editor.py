"""Native code-server startup on Windows. Keep Node and its children in one job."""
from pathlib import Path
import shutil
import uuid
import subprocess

import win32api
import win32event
import win32job
import win32process


def editor_command(binary):
    path = binary if Path(binary).is_absolute() and Path(binary).is_file() else shutil.which(binary)
    if not path:
        raise FileNotFoundError(binary)
    entry = Path(path)
    if entry.suffix.lower() == ".cmd":
        root = entry.parent.parent
        if (root / "lib/node.exe").is_file() and (root / "out/node/entry.js").is_file():
            return [str(root / "lib/node.exe"), str(root / "out/node/entry.js")]
        # The global npm bin shim runs this entry point. Invoke Node directly so
        # workspace paths and metacharacters never pass through cmd.exe.
        entry = entry.parent / "node_modules" / "code-server" / "out" / "node" / "entry.js"
    if entry.suffix.lower() in {".js", ".cjs"}:
        node = shutil.which("node.exe")
        if not node or not entry.is_file():
            raise FileNotFoundError(f"Missing Node or code-server entry point: {entry}")
        return [node, str(entry)]
    if entry.suffix.lower() != ".exe":
        raise OSError("Set TABANVIL_CODE_SERVER to code-server.cmd, entry.js or a native executable")
    return [str(entry)]


class WindowsEditorProcess:
    def __init__(self, binary, args, env):
        command = editor_command(binary) + args
        self.job = win32job.CreateJobObject(None, "tabanvil-" + uuid.uuid4().hex)
        self.handle = None
        try:
            kind = win32job.JobObjectExtendedLimitInformation
            limits = win32job.QueryInformationJobObject(self.job, kind)
            limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            win32job.SetInformationJobObject(self.job, kind, limits)
            # Assign before resuming so even the first Node child inherits the job.
            handle, thread, _, _ = win32process.CreateProcess(
                command[0], subprocess.list2cmdline(command), None, None, False,
                win32process.CREATE_SUSPENDED | subprocess.CREATE_NO_WINDOW,
                env, None, win32process.STARTUPINFO(),
            )
            self.handle = handle
            try:
                win32job.AssignProcessToJobObject(self.job, handle)
                win32process.ResumeThread(thread)
            except BaseException:
                win32api.TerminateProcess(handle, 1)
                raise
            finally:
                thread.Close()
        except BaseException:
            self.stop()
            raise

    @property
    def returncode(self):
        if win32event.WaitForSingleObject(self.handle, 0) == win32event.WAIT_TIMEOUT:
            return None
        return win32process.GetExitCodeProcess(self.handle)

    def stop(self):
        self.job.Close()
        if self.handle is not None:
            win32event.WaitForSingleObject(self.handle, 5000)
            self.handle.Close()
