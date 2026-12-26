// dsh-webdav-sync 环境整合包（EXE）的 Windows 引导器。
//
// 由 lib/export.mjs 在导出时用 .NET Framework 自带的 csc.exe 编译，然后拼在
// payload.zip 前面（尾部 56 字节记录 payload 的 SHA-256/长度/偏移与 magic）。
// 运行环境只要求 Windows 10/11 x64 自带的 .NET Framework 4.x，不要求预先安装 DSH。
//
// 流程：
//   1. 校验并解出自身携带的 payload；
//   2. 检测已安装的 DeepSeek Harness 及版本；
//   3. 未安装 → 下载/使用官方安装包静默安装；
//      版本不一致 → 弹窗询问是否覆盖（是=覆盖安装；否=保留现有版本并继续恢复；取消=退出）；
//      已安装且版本一致 → 不重装，直接恢复；
//   4. 要求 DSH 已退出（避免运行时改 profile），用 DSH 自带的 Node 运行离线恢复引擎；
//   5. 恢复成功后启动 DSH。
//
// 命令行选项（也给自动化测试使用）：
//   --silent              无弹窗；版本不一致时默认保留现有版本（等价 --no）
//   --yes                 版本不一致时覆盖安装
//   --no                  版本不一致时保留现有版本并继续恢复
//   --dry-run             只输出检测与决策，不下载、不安装、不写 DSH_HOME
//   --installer <exe>     使用本地 DSH 安装包（离线/测试），不下载
//   --dsh-home <dir>      覆盖 DSH_HOME（默认环境变量 DSH_HOME 或 %USERPROFILE%\.dsh）
//   --workdir <dir>       把解包目录固定到指定位置（默认临时目录，结束后清理）
//   --extract <dir>       只把 payload 解包到目录并退出
//   --node <exe>          覆盖执行恢复引擎的 Node 可执行文件
//   --no-launch           恢复后不启动 DSH
//   --skip-process-check  跳过「DSH 正在运行」检测（仅测试/高级用法）
//   --help
//
// 测试钩子：环境变量 DSH_ENV_RESTORE_INSTALL_ROOT 指定/模拟安装根（值 "__none__" 表示未安装）。
//
// 代码须保持 C# 5 兼容（.NET Framework 4.x 的 csc.exe 不认识新语法）。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace DshEnvRestore
{
    internal sealed class Options
    {
        public bool Silent;
        public bool DryRun;
        public bool Yes;
        public bool No;
        public bool NoLaunch;
        public bool SkipProcessCheck;
        public bool Help;
        public string InstallerPath;
        public string WorkDir;
        public string ExtractDir;
        public string NodeOverride;
        public string DshHomeOverride;
    }

    internal sealed class DshInstall
    {
        public string Root = "";
        public string Version = "";
        public string Source = "";
    }

    internal sealed class FeedInfo
    {
        public string Version = "";
        public string Url = "";
        public string Sha512 = "";
        public long Size;
    }

    internal static class Program
    {
        private const string Magic = "DSHENV01";
        private const int FooterBytes = 56;
        private const string AppExeName = "DeepSeek Harness.exe";
        private const string FeedUrl = "https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml";
        private const string OfficialInstallerBase = "https://download.deepseek.com/dsh-desk/bin/win-x64";
        private const string OfficialLatestUrl = "https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe";
        private const string OfficialHost = "download.deepseek.com";
        private const string VersionPattern = @"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$";

        [DllImport("kernel32.dll")]
        private static extern bool SetConsoleOutputCP(uint codePage);

        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

        private static int Main(string[] args)
        {
            try
            {
                SetConsoleOutputCP(65001);
                try { Console.OutputEncoding = Utf8NoBom; } catch { }
            }
            catch { }

            Options opt;
            try
            {
                opt = ParseArgs(args);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("参数错误：" + ex.Message);
                Console.Error.WriteLine("使用 --help 查看用法。");
                return 2;
            }
            if (opt.Help)
            {
                Console.WriteLine(HelpText());
                return 0;
            }
            try
            {
                if (!opt.Silent && !opt.DryRun && string.IsNullOrEmpty(opt.ExtractDir))
                {
                    try { Application.EnableVisualStyles(); } catch { }
                }
                return Run(opt);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("错误：" + ex.Message);
                if (!opt.Silent && !opt.DryRun && string.IsNullOrEmpty(opt.ExtractDir))
                {
                    try
                    {
                        MessageBox.Show(ex.Message, "DeepSeek Harness 环境恢复失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                    catch { }
                }
                return 1;
            }
        }

        private static string HelpText()
        {
            return string.Join("\n", new string[] {
                "DeepSeek Harness 环境整合包恢复器",
                "",
                "双击运行即可：未安装 DSH 时会自动安装；版本不同会询问是否覆盖；",
                "已安装时会保留 DSH 并导入插件与配置；最后启动 DSH。",
                "",
                "用法：dsh-env-*.exe [选项]",
                "  --silent              无弹窗模式（版本不一致时默认保留现有版本）",
                "  --yes                 版本不一致时覆盖安装为整合包对应版本",
                "  --no                  版本不一致时保留现有版本并继续恢复",
                "  --dry-run             只输出检测结果与决策，不执行安装或写盘",
                "  --installer <exe>     使用本地 DSH 安装包，不联网下载",
                "  --dsh-home <dir>      指定 DSH_HOME",
                "  --workdir <dir>       指定解包目录（结束后保留）",
                "  --extract <dir>       只解包 payload 到指定目录后退出",
                "  --node <exe>          指定运行恢复引擎的 Node",
                "  --no-launch           恢复后不启动 DSH",
                "  --skip-process-check  跳过 DSH 运行中检测",
                "  --help                显示本帮助",
            });
        }

        private static Options ParseArgs(string[] args)
        {
            Options opt = new Options();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                switch (a)
                {
                    case "--silent": opt.Silent = true; break;
                    case "--dry-run": opt.DryRun = true; break;
                    case "--yes": opt.Yes = true; break;
                    case "--no": opt.No = true; break;
                    case "--no-launch": opt.NoLaunch = true; break;
                    case "--skip-process-check": opt.SkipProcessCheck = true; break;
                    case "--help":
                    case "-h":
                    case "/?": opt.Help = true; break;
                    case "--installer": opt.InstallerPath = NextValue(args, ref i, a); break;
                    case "--workdir": opt.WorkDir = NextValue(args, ref i, a); break;
                    case "--extract": opt.ExtractDir = NextValue(args, ref i, a); break;
                    case "--node": opt.NodeOverride = NextValue(args, ref i, a); break;
                    case "--dsh-home": opt.DshHomeOverride = NextValue(args, ref i, a); break;
                    default:
                        throw new Exception("未知参数 " + a);
                }
            }
            if (opt.Yes && opt.No) throw new Exception("--yes 与 --no 不能同时使用");
            return opt;
        }

        private static string NextValue(string[] args, ref int index, string flag)
        {
            if (index + 1 >= args.Length) throw new Exception(flag + " 缺少值");
            index++;
            return args[index];
        }

        private static int Run(Options opt)
        {
            string selfPath = System.Reflection.Assembly.GetExecutingAssembly().Location;
            byte[] self = File.ReadAllBytes(selfPath);
            byte[] payloadBytes;
            byte[] payloadSha = ReadAndVerifyFooter(self, out payloadBytes);
            string payloadShaHex = ToHex(payloadSha);
            Console.WriteLine("DeepSeek Harness 环境整合包恢复器");
            Console.WriteLine("载荷 SHA-256：" + payloadShaHex);

            string workRoot;
            string payloadDir;
            bool keepWork = false;
            if (!string.IsNullOrEmpty(opt.ExtractDir))
            {
                string target = Path.GetFullPath(opt.ExtractDir);
                ExtractPayload(payloadBytes, target);
                Console.WriteLine("payload 已解包到：" + target);
                return 0;
            }
            if (!string.IsNullOrEmpty(opt.WorkDir))
            {
                workRoot = Path.GetFullPath(opt.WorkDir);
                Directory.CreateDirectory(workRoot);
                payloadDir = Path.Combine(workRoot, "payload");
                if (Directory.Exists(payloadDir)) throw new Exception("工作目录里已存在 payload 子目录，请换一个空目录：" + workRoot);
                ExtractPayload(payloadBytes, payloadDir);
                keepWork = true;
            }
            else
            {
                workRoot = Path.Combine(Path.GetTempPath(), "dsh-env-restore-" + Guid.NewGuid().ToString("N"));
                payloadDir = workRoot;
                Directory.CreateDirectory(payloadDir);
                ExtractPayload(payloadBytes, payloadDir);
            }

            try
            {
                Dictionary<string, string> meta = ReadPackMeta(Path.Combine(payloadDir, "pack.meta"));
                string desired = Get(meta, "dshVersion");
                string mode = Get(meta, "mode");
                string profileName = Get(meta, "profileName");
                if (meta.ContainsKey("format") && Get(meta, "format") != "dsh-env-pack")
                    throw new Exception("不是兼容的 DSH 环境整合包：format=" + Get(meta, "format"));
                if (Get(meta, "formatVersion") != "1")
                    throw new Exception("不支持的整合包格式版本：" + Get(meta, "formatVersion"));
                if (mode != "full" && mode != "sanitized")
                    throw new Exception("整合包 mode 不合法：" + mode);
                if (!Regex.IsMatch(desired, VersionPattern))
                    throw new Exception("整合包记录的 DSH 版本不合法：" + desired);
                string credentialNote = mode == "sanitized"
                    ? "脱敏分享包（不含 .credentials.yaml 与敏感字段）"
                    : "完整包（包含凭据与原始配置，请勿外传）";
                Console.WriteLine("整合包类型：" + credentialNote);
                Console.WriteLine("整合包对应 DSH 版本：" + desired);
                if (!string.IsNullOrEmpty(profileName)) Console.WriteLine("来源 profile：" + profileName);

                string dshHome = ResolveDshHome(opt);
                Console.WriteLine("DSH_HOME：" + dshHome);

                DshInstall installed = FindInstalledDsh();
                bool isInstalled = installed != null;
                bool versionMatch = isInstalled && NormalizeVersion(installed.Version) == NormalizeVersion(desired);
                bool overwrite = false;
                string action;
                bool requiresPrompt = false;
                if (!isInstalled)
                {
                    action = "install";
                }
                else if (versionMatch)
                {
                    action = "apply-only";
                }
                else if (opt.Yes)
                {
                    action = "overwrite";
                    overwrite = true;
                }
                else if (opt.No || opt.Silent)
                {
                    action = "apply-only";
                }
                else
                {
                    action = "prompt";
                    requiresPrompt = true;
                }

                if (opt.DryRun)
                {
                    Console.WriteLine("installed=" + (isInstalled ? "true" : "false"));
                    Console.WriteLine("installedVersion=" + (isInstalled ? installed.Version : ""));
                    Console.WriteLine("installRoot=" + (isInstalled ? installed.Root : ""));
                    Console.WriteLine("installSource=" + (isInstalled ? installed.Source : ""));
                    Console.WriteLine("desiredVersion=" + desired);
                    Console.WriteLine("mode=" + mode);
                    Console.WriteLine("dshHome=" + dshHome);
                    Console.WriteLine("action=" + action);
                    Console.WriteLine("overwrite=" + (overwrite ? "true" : "false"));
                    Console.WriteLine("requiresPrompt=" + (requiresPrompt ? "true" : "false"));
                    Console.WriteLine("payloadDir=" + payloadDir);
                    return 0;
                }

                if (isInstalled)
                {
                    Console.WriteLine("检测到已安装 DeepSeek Harness " + installed.Version + "：" + installed.Root);
                }
                else
                {
                    Console.WriteLine("未检测到已安装的 DeepSeek Harness，将先安装整合包对应版本 " + desired);
                }

                if (action == "prompt")
                {
                    string prompt = "检测到已安装的 DeepSeek Harness " + installed.Version + "，与整合包对应的版本 " + desired + " 不一致。\n\n是否覆盖安装为 " + desired + "？\n\n" +
                        "“是”：下载并覆盖安装为 " + desired + "，然后恢复插件与配置。\n" +
                        "“否”：保留现有 DSH 版本，继续恢复插件与配置（版本不一致可能导致部分插件不可用）。\n" +
                        "“取消”：退出，不做任何修改。";
                    DialogResult choice = MessageBox.Show(prompt, "DeepSeek Harness 版本不一致", MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button1);
                    if (choice == DialogResult.Cancel) return 2;
                    if (choice == DialogResult.Yes)
                    {
                        overwrite = true;
                        action = "overwrite";
                    }
                    else
                    {
                        action = "apply-only";
                        Console.WriteLine("选择保留现有版本 " + installed.Version + "，继续恢复插件与配置。");
                    }
                }
                else if (isInstalled && !versionMatch)
                {
                    Console.WriteLine("版本不一致（已安装 " + installed.Version + "，整合包 " + desired + "）：" + (overwrite ? "将覆盖安装" : "保留现有版本，继续恢复插件与配置"));
                    if (!overwrite)
                    {
                        Console.WriteLine("选择保留现有版本 " + installed.Version + "，继续恢复插件与配置。");
                    }
                }

                if (!opt.SkipProcessCheck)
                {
                    if (!EnsureDshStopped(opt))
                    {
                        Console.WriteLine("用户取消了恢复（DSH 仍在运行）。");
                        return 2;
                    }
                }

                string installRoot;
                if (action == "install" || action == "overwrite")
                {
                    installRoot = InstallDsh(opt, desired, action == "overwrite" ? installed : null, meta);
                }
                else
                {
                    installRoot = installed.Root;
                }
                Console.WriteLine("目标 DSH 安装目录：" + installRoot);

                // 官方版本一致时也再确认一次最终版本。
                string finalVersion = DetectVersion(installRoot);
                if (NormalizeVersion(finalVersion) != NormalizeVersion(desired))
                {
                    Console.WriteLine("提示：最终 DSH 版本为 " + (finalVersion == "" ? "(未知)" : finalVersion) + "，与整合包对应版本 " + desired + " 不一致。");
                }

                if (!opt.SkipProcessCheck)
                {
                    if (!EnsureDshStopped(opt))
                    {
                        Console.WriteLine("用户取消了恢复（DSH 仍在运行）。");
                        return 2;
                    }
                }

                string nodeExe;
                bool electronAsNode = false;
                string bundledNode = Path.Combine(installRoot, "resources", "runtime", "primary-runtime", "dependencies", "node", "bin", "node.exe");
                if (!string.IsNullOrEmpty(opt.NodeOverride))
                {
                    nodeExe = Path.GetFullPath(opt.NodeOverride);
                    if (!File.Exists(nodeExe)) throw new Exception("--node 指定的可执行文件不存在：" + nodeExe);
                }
                else if (File.Exists(bundledNode))
                {
                    nodeExe = bundledNode;
                }
                else if (File.Exists(Path.Combine(installRoot, AppExeName)))
                {
                    nodeExe = Path.Combine(installRoot, AppExeName);
                    electronAsNode = true;
                }
                else
                {
                    throw new Exception("找不到 DSH 自带的 Node 运行环境（" + bundledNode + "）");
                }
                string engineEntry = Path.Combine(payloadDir, "engine", "restore-cli.mjs");
                if (!File.Exists(engineEntry)) throw new Exception("整合包缺少恢复引擎：" + engineEntry);
                string resultPath = Path.Combine(workRoot, "restore-result.json");

                Console.WriteLine("正在恢复配置与插件（请勿关闭本窗口）...");
                ProcessStartInfo engineInfo = new ProcessStartInfo();
                engineInfo.FileName = nodeExe;
                engineInfo.Arguments = string.Join(" ", new string[] {
                    QuoteArg(engineEntry),
                    "--payload", QuoteArg(payloadDir),
                    "--dsh-install", QuoteArg(installRoot),
                    "--dsh-home", QuoteArg(dshHome),
                    "--profile", "desktop",
                    "--result", QuoteArg(resultPath),
                });
                engineInfo.WorkingDirectory = payloadDir;
                engineInfo.UseShellExecute = false;
                engineInfo.CreateNoWindow = false;
                if (electronAsNode) engineInfo.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
                // 让引擎输出的 UTF-8 中文在控制台正常显示（父进程已设代码页，子进程继承）。
                int engineCode;
                using (Process child = Process.Start(engineInfo))
                {
                    child.WaitForExit();
                    engineCode = child.ExitCode;
                }

                string resultText = File.Exists(resultPath) ? File.ReadAllText(resultPath, Encoding.UTF8) : "";
                bool resultOk = Regex.IsMatch(resultText, "\"ok\"\\s*:\\s*true");
                if (engineCode != 0 || !resultOk)
                {
                    string errorText = ExtractJsonString(resultText, "error");
                    if (string.IsNullOrEmpty(errorText))
                    {
                        string warningText = ExtractLastWarning(resultText);
                        errorText = string.IsNullOrEmpty(warningText) ? "恢复引擎返回失败（退出码 " + engineCode + "）" : warningText;
                    }
                    Console.Error.WriteLine("恢复失败：" + errorText);
                    if (!opt.Silent)
                    {
                        try { MessageBox.Show(errorText, "恢复未完成", MessageBoxButtons.OK, MessageBoxIcon.Error); } catch { }
                    }
                    return 1;
                }

                Console.WriteLine("配置与插件恢复完成。");
                if (!opt.Silent && !opt.NoLaunch)
                {
                    try
                    {
                        string summary = "DeepSeek Harness 环境恢复完成。\n\n" +
                            (mode == "sanitized" ? "这是脱敏分享包：请在 DSH 设置里补填 API 密钥/登录信息。\n" : "") +
                            "点击“确定”后将启动 DeepSeek Harness。";
                        MessageBox.Show(summary, "恢复完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    catch { }
                }
                if (mode == "sanitized")
                {
                    Console.WriteLine("提醒：这是脱敏分享包，不含 API 密钥/凭据；启动 DSH 后请在设置中补填。");
                }
                if (!opt.NoLaunch)
                {
                    string exePath = Path.Combine(installRoot, AppExeName);
                    if (File.Exists(exePath))
                    {
                        try
                        {
                            ProcessStartInfo launch = new ProcessStartInfo(exePath);
                            launch.UseShellExecute = true;
                            launch.WorkingDirectory = installRoot;
                            Process.Start(launch);
                            Console.WriteLine("已启动 DeepSeek Harness。");
                        }
                        catch (Exception ex)
                        {
                            Console.Error.WriteLine("启动 DeepSeek Harness 失败，请手动启动：" + ex.Message);
                        }
                    }
                }
                return 0;
            }
            finally
            {
                if (!keepWork)
                {
                    try { Directory.Delete(workRoot, true); } catch { }
                }
            }
        }

        private static string QuoteArg(string value)
        {
            // Windows 命令行参数：反斜杠转义 + 双引号包裹（路径不含引号，足够）。
            StringBuilder sb = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char c in value)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0) sb.Append('\\', backslashes);
                    backslashes = 0;
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static byte[] ReadAndVerifyFooter(byte[] file, out byte[] payload)
        {
            if (file.Length < 2 || file[0] != 0x4D || file[1] != 0x5A)
                throw new Exception("当前文件不是有效的 Windows 可执行文件");
            if (file.Length < FooterBytes + 2)
                throw new Exception("文件过短，不是 DSH 环境整合包");
            int footerStart = file.Length - FooterBytes;
            if (Encoding.ASCII.GetString(file, footerStart + 48, 8) != Magic)
                throw new Exception("文件末尾缺少 DSH 环境整合包标记（DSHENV01）");
            ulong payloadSize = BitConverter.ToUInt64(file, footerStart + 32);
            ulong stubSize = BitConverter.ToUInt64(file, footerStart + 40);
            if (payloadSize == 0 || stubSize < 2 || payloadSize > (ulong)int.MaxValue || stubSize > (ulong)int.MaxValue)
                throw new Exception("整合包尾部记录的尺寸不合法");
            if ((long)stubSize + (long)payloadSize + FooterBytes != (long)file.Length)
                throw new Exception("整合包尾部记录的偏移与文件长度不一致");
            int stubLen = (int)stubSize;
            int payloadLen = (int)payloadSize;
            byte[] payloadLocal = new byte[payloadLen];
            Buffer.BlockCopy(file, stubLen, payloadLocal, 0, payloadLen);
            byte[] expected = new byte[32];
            Buffer.BlockCopy(file, footerStart, expected, 0, 32);
            byte[] actual;
            using (SHA256 sha = SHA256.Create())
            {
                actual = sha.ComputeHash(payloadLocal);
            }
            if (!BytesEqual(expected, actual))
                throw new Exception("整合包载荷 SHA-256 校验失败，文件可能已损坏或被篡改");
            payload = payloadLocal;
            return actual;
        }

        private static bool BytesEqual(byte[] a, byte[] b)
        {
            if (a.Length != b.Length) return false;
            for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
            return true;
        }

        private static string ToHex(byte[] bytes)
        {
            char[] chars = new char[bytes.Length * 2];
            const string digits = "0123456789abcdef";
            for (int i = 0; i < bytes.Length; i++)
            {
                chars[i * 2] = digits[bytes[i] >> 4];
                chars[i * 2 + 1] = digits[bytes[i] & 0xF];
            }
            return new string(chars);
        }

        // 防路径穿越地解包 payload（不直接使用 ZipFile.ExtractToDirectory）。
        private static void ExtractPayload(byte[] payloadBytes, string destination)
        {
            string dest = Path.GetFullPath(destination);
            Directory.CreateDirectory(dest);
            string destPrefix = dest.EndsWith(Path.DirectorySeparatorChar.ToString()) ? dest : dest + Path.DirectorySeparatorChar;
            string tempZip = Path.Combine(Path.GetTempPath(), "dsh-env-payload-" + Guid.NewGuid().ToString("N") + ".zip");
            try
            {
                File.WriteAllBytes(tempZip, payloadBytes);
                using (ZipArchive archive = ZipFile.OpenRead(tempZip))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string rel = entry.FullName;
                        if (string.IsNullOrEmpty(rel)) continue;
                        if (rel.IndexOf('\\') >= 0) throw new Exception("payload 条目含反斜杠，拒绝解包：" + rel);
                        if (rel.StartsWith("/") || rel.IndexOf(':') >= 0) throw new Exception("payload 条目是绝对路径，拒绝解包：" + rel);
                        string target = Path.GetFullPath(Path.Combine(dest, rel.Replace('/', Path.DirectorySeparatorChar)));
                        if (!target.StartsWith(destPrefix, StringComparison.OrdinalIgnoreCase) && !string.Equals(target, dest, StringComparison.OrdinalIgnoreCase))
                            throw new Exception("payload 条目逃出解包目录，拒绝：" + rel);
                        if (entry.FullName.EndsWith("/"))
                        {
                            Directory.CreateDirectory(target);
                            continue;
                        }
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        entry.ExtractToFile(target, true);
                    }
                }
            }
            finally
            {
                try { if (File.Exists(tempZip)) File.Delete(tempZip); } catch { }
            }
        }

        private static Dictionary<string, string> ReadPackMeta(string file)
        {
            if (!File.Exists(file)) throw new Exception("整合包缺少 pack.meta");
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (string line in File.ReadAllLines(file, Encoding.UTF8))
            {
                int index = line.IndexOf('=');
                if (index <= 0) continue;
                map[line.Substring(0, index)] = line.Substring(index + 1);
            }
            return map;
        }

        private static string Get(Dictionary<string, string> map, string key)
        {
            string value;
            return map.TryGetValue(key, out value) ? value : "";
        }

        private static string ResolveDshHome(Options opt)
        {
            if (!string.IsNullOrEmpty(opt.DshHomeOverride)) return Path.GetFullPath(opt.DshHomeOverride);
            string env = Environment.GetEnvironmentVariable("DSH_HOME");
            if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(env.Trim());
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dsh");
        }

        private static string NormalizeVersion(string version)
        {
            if (version == null) return "";
            string text = version.Trim();
            if (text.StartsWith("v") || text.StartsWith("V")) text = text.Substring(1);
            return text.ToLowerInvariant();
        }

        private static DshInstall FindInstalledDsh()
        {
            string testRoot = Environment.GetEnvironmentVariable("DSH_ENV_RESTORE_INSTALL_ROOT");
            if (!string.IsNullOrEmpty(testRoot))
            {
                if (testRoot == "__none__" || testRoot == "-") return null;
                string root = Path.GetFullPath(testRoot.Trim());
                if (File.Exists(Path.Combine(root, AppExeName)))
                    return new DshInstall { Root = root, Version = DetectVersion(root), Source = "env-test-root" };
                return null;
            }

            List<string> candidates = new List<string>();
            List<string> registryRoots = new List<string>();
            string[] uninstallKeys = new string[] {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            };
            RegistryKey[] hives = new RegistryKey[] { Registry.LocalMachine, Registry.CurrentUser };
            foreach (RegistryKey hive in hives)
            {
                foreach (string keyPath in uninstallKeys)
                {
                    try
                    {
                        using (RegistryKey baseKey = hive.OpenSubKey(keyPath))
                        {
                            if (baseKey == null) continue;
                            foreach (string subName in baseKey.GetSubKeyNames())
                            {
                                try
                                {
                                    using (RegistryKey sub = baseKey.OpenSubKey(subName))
                                    {
                                        if (sub == null) continue;
                                        string displayName = Convert.ToString(sub.GetValue("DisplayName"));
                                        if (string.IsNullOrEmpty(displayName) || displayName.IndexOf("DeepSeek Harness", StringComparison.OrdinalIgnoreCase) < 0) continue;
                                        string loc = Convert.ToString(sub.GetValue("InstallLocation"));
                                        if (!string.IsNullOrEmpty(loc) && Directory.Exists(loc))
                                        {
                                            candidates.Add(loc.Trim('"', ' '));
                                            registryRoots.Add((Convert.ToString(sub.GetValue("DisplayVersion")) ?? "").Trim());
                                        }
                                        string icon = Convert.ToString(sub.GetValue("DisplayIcon"));
                                        if (!string.IsNullOrEmpty(icon))
                                        {
                                            int comma = icon.LastIndexOf(',');
                                            string iconPath = comma > 0 ? icon.Substring(0, comma).Trim('"', ' ') : icon.Trim('"', ' ');
                                            string dir = Path.GetDirectoryName(iconPath);
                                            if (!string.IsNullOrEmpty(dir) && File.Exists(Path.Combine(dir, AppExeName))) candidates.Add(dir);
                                        }
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                    catch { }
                }
            }
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "DeepSeek Harness"));
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "DeepSeek Harness"));
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            if (!string.IsNullOrEmpty(pf86)) candidates.Add(Path.Combine(pf86, "DeepSeek Harness"));

            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < candidates.Count; i++)
            {
                string root;
                try { root = Path.GetFullPath(candidates[i]); } catch { continue; }
                if (!seen.Add(root)) continue;
                string exe = Path.Combine(root, AppExeName);
                if (!File.Exists(exe)) continue;
                string version = DetectVersion(root);
                string source = "path";
                if (string.IsNullOrEmpty(version) && i < registryRoots.Count)
                {
                    version = registryRoots[i];
                    source = "registry";
                }
                return new DshInstall { Root = root, Version = version, Source = source };
            }
            return null;
        }

        private static string DetectVersion(string root)
        {
            string exe = Path.Combine(root, AppExeName);
            try
            {
                FileVersionInfo info = FileVersionInfo.GetVersionInfo(exe);
                string fv = info == null ? "" : (info.FileVersion ?? "").Trim();
                if (Regex.IsMatch(fv, VersionPattern)) return fv;
                string pv = info == null ? "" : (info.ProductVersion ?? "").Trim();
                if (Regex.IsMatch(pv, VersionPattern)) return pv;
            }
            catch { }
            string cmd = Path.Combine(root, "resources", "runtime", "cli", "bin", "dsh.cmd");
            if (File.Exists(cmd))
            {
                try
                {
                    string output = RunCapture("cmd.exe", "/d /s /c \"\"" + cmd + "\" --version\"", 15000);
                    foreach (string rawLine in output.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        string line = rawLine.Trim();
                        if (Regex.IsMatch(line, VersionPattern)) return line;
                    }
                }
                catch { }
            }
            return "";
        }

        private static string RunCapture(string fileName, string arguments, int timeoutMs)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = fileName;
            psi.Arguments = arguments;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            StringBuilder stdout = new StringBuilder();
            StringBuilder stderr = new StringBuilder();
            using (Process p = new Process())
            {
                p.StartInfo = psi;
                p.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) stdout.AppendLine(e.Data); };
                p.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) stderr.AppendLine(e.Data); };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                if (!p.WaitForExit(timeoutMs))
                {
                    try { p.Kill(); } catch { }
                    throw new Exception("命令超时：" + fileName);
                }
                p.WaitForExit();
            }
            return stdout.ToString();
        }

        private static bool IsDshRunning()
        {
            try
            {
                Process[] processes = Process.GetProcessesByName("DeepSeek Harness");
                return processes != null && processes.Length > 0;
            }
            catch { return false; }
        }

        private static bool EnsureDshStopped(Options opt)
        {
            while (IsDshRunning())
            {
                Console.WriteLine("检测到 DeepSeek Harness 正在运行。恢复配置/覆盖安装前必须先完全退出 DSH（包括托盘）。");
                if (opt.Silent) return false;
                DialogResult result = MessageBox.Show(
                    "检测到 DeepSeek Harness 正在运行。\n\n请完全退出 DeepSeek Harness（含系统托盘图标），然后点击“重试”。\n点击“取消”退出恢复。",
                    "请先关闭 DeepSeek Harness",
                    MessageBoxButtons.RetryCancel,
                    MessageBoxIcon.Warning);
                if (result != DialogResult.Retry) return false;
                Thread.Sleep(600);
            }
            return true;
        }

        private static bool IsAllowedInstallerUrl(string url)
        {
            try
            {
                Uri uri = new Uri(url);
                return uri.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase)
                    && uri.Host.Equals(OfficialHost, StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        private static string OfficialInstallerUrl(string version)
        {
            return OfficialInstallerBase + "/deepseek-harness-" + version + "-win-x64.exe";
        }

        private static string YamlScalar(string text, string key)
        {
            Match match = Regex.Match(text, "^" + Regex.Escape(key) + ":\\s*(.*)$", RegexOptions.Multiline);
            if (!match.Success) return "";
            string value = match.Groups[1].Value.Trim();
            if (Regex.IsMatch(value, "^[>|][+-]?\\d*$")) value = "";
            if (value.Length == 0)
            {
                string rest = text.Substring(match.Index + match.Length);
                StringBuilder parts = new StringBuilder();
                foreach (string rawLine in rest.Split(new char[] { '\n' }))
                {
                    string line = rawLine.TrimEnd('\r');
                    if (line.Trim().Length == 0) continue;
                    if (line.StartsWith(" ") || line.StartsWith("\t")) parts.Append(line.Trim());
                    else break;
                }
                value = parts.ToString();
            }
            return value.Trim().Trim('\'', '"').Trim();
        }

        private static string DownloadText(string url, int timeoutMs)
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
            request.Proxy = WebRequest.DefaultWebProxy;
            request.Credentials = CredentialCache.DefaultCredentials;
            request.UserAgent = "dsh-env-restore/1.0";
            request.Timeout = timeoutMs;
            request.ReadWriteTimeout = timeoutMs;
            request.AllowAutoRedirect = true;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            using (Stream stream = response.GetResponseStream())
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }

        private static FeedInfo FetchStableFeed()
        {
            try
            {
                string text = DownloadText(FeedUrl, 15000);
                FeedInfo feed = new FeedInfo();
                feed.Version = YamlScalar(text, "version");
                feed.Url = YamlScalar(text, "path");
                if (string.IsNullOrEmpty(feed.Url)) feed.Url = YamlScalar(text, "url");
                feed.Sha512 = YamlScalar(text, "sha512");
                Match sizeMatch = Regex.Match(text, "^\\s*size:\\s*(\\d+)\\s*$", RegexOptions.Multiline);
                if (sizeMatch.Success)
                {
                    long size;
                    if (long.TryParse(sizeMatch.Groups[1].Value, out size)) feed.Size = size;
                }
                if (!IsAllowedInstallerUrl(feed.Url) || string.IsNullOrEmpty(feed.Version)) return null;
                return feed;
            }
            catch { return null; }
        }

        private static string ResolveInstaller(Options opt, string desired, Dictionary<string, string> meta, out string expectedSha512, out long expectedSize)
        {
            expectedSha512 = "";
            expectedSize = 0;
            if (!string.IsNullOrEmpty(opt.InstallerPath))
            {
                string local = Path.GetFullPath(opt.InstallerPath);
                if (!File.Exists(local)) throw new Exception("--installer 指定的安装包不存在：" + local);
                return local;
            }
            string url = Get(meta, "installerUrl");
            string sha = Get(meta, "installerSha512");
            long size = 0;
            long.TryParse(Get(meta, "installerSize"), out size);
            if (string.IsNullOrEmpty(url) || string.IsNullOrEmpty(sha) || size <= 0)
            {
                FeedInfo feed = FetchStableFeed();
                if (feed != null && feed.Version == desired && !string.IsNullOrEmpty(feed.Sha512))
                {
                    url = feed.Url;
                    sha = feed.Sha512;
                    size = feed.Size;
                }
                else if (string.IsNullOrEmpty(url) || !IsAllowedInstallerUrl(url))
                {
                    url = OfficialInstallerUrl(desired);
                    if (feed != null && feed.Version == desired)
                    {
                        url = feed.Url;
                        sha = feed.Sha512;
                        size = feed.Size;
                    }
                }
            }
            if (!IsAllowedInstallerUrl(url))
                throw new Exception("整合包记录的安装包地址不在官方域名 " + OfficialHost + " 下，拒绝下载：" + url);
            expectedSha512 = sha;
            expectedSize = size;
            string fileName = "deepseek-harness-" + desired + "-win-x64.exe";
            string dir = Path.Combine(Path.GetTempPath(), "dsh-installers");
            Directory.CreateDirectory(dir);
            string target = Path.Combine(dir, fileName);
            if (File.Exists(target))
            {
                try
                {
                    VerifyInstallerHash(target, expectedSha512, expectedSize);
                    Console.WriteLine("复用已下载的安装包：" + target);
                    return target;
                }
                catch { try { File.Delete(target); } catch { } }
            }
            Console.WriteLine("下载 DSH " + desired + " 官方安装包：" + url);
            DownloadInstaller(url, target, expectedSha512, expectedSize);
            return target;
        }

        private static string Sha512Base64(string filePath)
        {
            using (SHA512 sha = SHA512.Create())
            using (FileStream stream = File.OpenRead(filePath))
            {
                return Convert.ToBase64String(sha.ComputeHash(stream));
            }
        }

        private static void VerifyInstallerHash(string filePath, string expectedSha512, long expectedSize)
        {
            FileInfo info = new FileInfo(filePath);
            if (expectedSize > 0 && info.Length != expectedSize)
                throw new Exception("安装包大小不符：期望 " + expectedSize + "，实际 " + info.Length);
            if (!string.IsNullOrEmpty(expectedSha512))
            {
                string actual = Sha512Base64(filePath);
                if (!string.Equals(actual, expectedSha512, StringComparison.Ordinal))
                    throw new Exception("安装包 SHA-512 校验失败");
            }
            else
            {
                Console.WriteLine("提示：没有该版本的官方哈希记录，跳过安装包完整性校验。");
            }
        }

        private static void DownloadInstaller(string url, string target, string expectedSha512, long expectedSize)
        {
            string part = target + ".part";
            Exception last = null;
            for (int attempt = 1; attempt <= 2; attempt++)
            {
                try
                {
                    if (File.Exists(part)) File.Delete(part);
                    HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                    request.Proxy = WebRequest.DefaultWebProxy;
                    request.Credentials = CredentialCache.DefaultCredentials;
                    request.UserAgent = "dsh-env-restore/1.0";
                    request.Timeout = 60000;
                    request.ReadWriteTimeout = 60000;
                    request.AllowAutoRedirect = true;
                    using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                    using (Stream stream = response.GetResponseStream())
                    using (FileStream file = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        long total = response.ContentLength;
                        byte[] buffer = new byte[65536];
                        long received = 0;
                        int lastBucket = -1;
                        int read;
                        while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            file.Write(buffer, 0, read);
                            received += read;
                            if (total > 0)
                            {
                                int pct = (int)(received * 100L / total);
                                int bucket = pct / 5;
                                if (bucket != lastBucket)
                                {
                                    lastBucket = bucket;
                                    Console.WriteLine("下载进度：" + pct + "%（" + (received / 1048576) + " / " + (total / 1048576) + " MiB）");
                                }
                            }
                        }
                    }
                    VerifyInstallerHash(part, expectedSha512, expectedSize);
                    if (File.Exists(target)) File.Delete(target);
                    File.Move(part, target);
                    return;
                }
                catch (Exception ex)
                {
                    last = ex;
                    Console.Error.WriteLine("下载失败（第 " + attempt + " 次）：" + ex.Message);
                    Thread.Sleep(1200);
                }
            }
            throw new Exception("安装包下载失败：" + (last != null ? last.Message : "未知错误"));
        }

        private static string InstallDsh(Options opt, string desired, DshInstall overwriteTarget, Dictionary<string, string> meta)
        {
            string sha;
            long size;
            string installer = ResolveInstaller(opt, desired, meta, out sha, out size);
            Console.WriteLine("开始静默安装 DeepSeek Harness " + desired + " ...");
            string targetRoot = overwriteTarget != null ? overwriteTarget.Root : "";
            string arguments = "/S";
            if (!string.IsNullOrEmpty(targetRoot)) arguments += " /D=" + targetRoot;
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = installer;
            psi.Arguments = arguments;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            try { psi.WorkingDirectory = Path.GetDirectoryName(installer); } catch { }
            using (Process p = Process.Start(psi))
            {
                if (!p.WaitForExit(15 * 60 * 1000))
                {
                    try { p.Kill(); } catch { }
                    throw new Exception("安装程序运行超时");
                }
                if (p.ExitCode != 0) throw new Exception("安装程序退出码 " + p.ExitCode + "，安装未成功");
            }
            Thread.Sleep(800);
            DshInstall after = FindInstalledDsh();
            if (after == null && !string.IsNullOrEmpty(targetRoot) && File.Exists(Path.Combine(targetRoot, AppExeName)))
            {
                after = new DshInstall { Root = targetRoot, Version = DetectVersion(targetRoot), Source = "install-target" };
            }
            if (after == null) throw new Exception("安装完成但未找到 DeepSeek Harness 安装目录");
            string afterVersion = DetectVersion(after.Root);
            if (NormalizeVersion(afterVersion) != NormalizeVersion(desired))
            {
                throw new Exception("安装后的 DSH 版本为 " + (afterVersion == "" ? "(未知)" : afterVersion) + "，与整合包对应版本 " + desired + " 不一致");
            }
            Console.WriteLine("DeepSeek Harness " + afterVersion + " 安装完成：" + after.Root);
            return after.Root;
        }

        private static string ExtractJsonString(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return "";
            Match match = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
            if (!match.Success) return "";
            try { return Regex.Unescape(match.Groups[1].Value); } catch { return match.Groups[1].Value; }
        }

        private static string ExtractLastWarning(string json)
        {
            if (string.IsNullOrEmpty(json)) return "";
            MatchCollection matches = Regex.Matches(json, "\"warnings\"\\s*:\\s*\\[(.*?)\\]", RegexOptions.Singleline);
            if (matches.Count == 0) return "";
            string body = matches[matches.Count - 1].Groups[1].Value;
            MatchCollection items = Regex.Matches(body, "\"((?:\\\\.|[^\"\\\\])*)\"");
            if (items.Count == 0) return "";
            try { return Regex.Unescape(items[items.Count - 1].Groups[1].Value); } catch { return items[items.Count - 1].Groups[1].Value; }
        }
    }
}
