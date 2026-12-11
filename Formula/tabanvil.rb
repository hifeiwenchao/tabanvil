class Tabanvil < Formula
  desc "Self-hosted browser IDE with Git, MySQL and Redis workspaces"
  homepage "https://github.com/hifeiwenchao/tabanvil"
  url "https://github.com/hifeiwenchao/tabanvil.git", revision: "34706d2155f7cf01c5f177058b2447004e9109e3"
  version "0.0.0-dev.20261211.1"
  license "MIT"
  head "https://github.com/hifeiwenchao/tabanvil.git", branch: "main"

  depends_on "node@24" => :build
  depends_on :macos

  def install
    ENV.prepend_path "PATH", Formula["node@24"].opt_bin
    system "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"
    system "npm", "run", "package"
    arch = Hardware::CPU.arm? ? "arm64" : "amd64"
    libexec.install (buildpath/"build/tabanvil-macos-#{arch}").children
    (libexec/"app/service-launcher-path").write "#{opt_libexec}/bin/tabanvil\n"
    bin.install_symlink libexec/"bin/tabanvil"
  end

  test do
    ENV["TABANVIL_CONFIG_DIR"] = (testpath/"config").to_s
    ENV["TABANVIL_DATA_DIR"] = (testpath/"data").to_s
    assert_match "passwd", shell_output("#{bin}/tabanvil --help")
    assert_match "已初始化", pipe_output("#{bin}/tabanvil init --workspace . --password-stdin", "123456\n", 0)
  end
end
