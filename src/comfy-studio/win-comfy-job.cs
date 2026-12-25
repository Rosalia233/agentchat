using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

class AgentChatWinComfyJob {
  const uint PROCESS_TERMINATE = 0x0001;
  const uint PROCESS_SET_QUOTA = 0x0100;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint SYNCHRONIZE = 0x00100000;
  const uint JOB_OBJECT_ALL_ACCESS = 0x1F001F;
  const uint JOB_OBJECT_QUERY = 0x0004;
  const uint JOB_OBJECT_TERMINATE = 0x0008;
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_NEW_CONSOLE = 0x00000010;
  const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const int STARTF_USESHOWWINDOW = 0x00000001;
  const int STARTF_USESTDHANDLES = 0x00000100;
  const short SW_HIDE = 0;
  const int ERROR_ALREADY_EXISTS = 183;
  const uint GENERIC_READ = 0x80000000;
  const uint GENERIC_WRITE = 0x40000000;
  const uint FILE_SHARE_READ = 0x00000001;
  const uint FILE_SHARE_WRITE = 0x00000002;
  const uint FILE_SHARE_DELETE = 0x00000004;
  const uint OPEN_ALWAYS = 4;
  const uint OPEN_EXISTING = 3;
  const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  const uint STILL_ACTIVE = 259;

  delegate bool ConsoleCtrlDelegate(uint ctrlType);
  static readonly ConsoleCtrlDelegate IgnoreCtrlHandler = (ctrlType) => true;

  [StructLayout(LayoutKind.Sequential)]
  struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    ref SECURITY_ATTRIBUTES lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFilePointerEx(IntPtr hFile, long liDistanceToMove, out long lpNewFilePointer, uint dwMoveMethod);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr OpenJobObjectW(uint dwDesiredAccess, bool bInheritHandle, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr ProcessHandle, IntPtr JobHandle, out bool Result);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME creation, out FILETIME exit, out FILETIME kernel, out FILETIME user);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool QueryFullProcessImageNameW(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);

  [DllImport("kernel32.dll")]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FreeConsole();

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AttachConsole(uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetConsoleCtrlHandler(ConsoleCtrlDelegate HandlerRoutine, bool Add);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);

  static string EscapeJson(string s) {
    if (string.IsNullOrEmpty(s)) return "";
    var sb = new StringBuilder(s.Length + 8);
    foreach (char c in s) {
      if (c == '\\') sb.Append("\\\\");
      else if (c == '"') sb.Append("\\\"");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
      else sb.Append(c);
    }
    return sb.ToString();
  }

  static string QuoteWin32Arg(string a) {
    if (a == null || a.Length == 0) return "\"\"";
    bool needsQuotes = false;
    for (int i = 0; i < a.Length; i++) {
      char c = a[i];
      if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\r' || c == '\v') {
        needsQuotes = true;
        break;
      }
    }
    if (!needsQuotes) return a;
    var sb = new StringBuilder();
    sb.Append('"');
    for (int i = 0; ; i++) {
      int backslashes = 0;
      while (i < a.Length && a[i] == '\\') {
        backslashes++;
        i++;
      }
      if (i == a.Length) {
        sb.Append('\\', backslashes * 2);
        break;
      }
      if (a[i] == '"') {
        sb.Append('\\', backslashes * 2 + 1);
        sb.Append('"');
      } else {
        sb.Append('\\', backslashes);
        sb.Append(a[i]);
      }
    }
    sb.Append('"');
    return sb.ToString();
  }

  static ulong FileTimeToUInt64(FILETIME ft) {
    return ((ulong)ft.dwHighDateTime << 32) | (ulong)ft.dwLowDateTime;
  }

  static string NormalizeJobName(string raw) {
    string trimmed = (raw ?? "").Trim();
    if (trimmed.StartsWith("Local\\", StringComparison.OrdinalIgnoreCase) || trimmed.StartsWith("Global\\", StringComparison.OrdinalIgnoreCase)) {
      return trimmed;
    }
    return "Local\\" + trimmed;
  }

  static void WriteAtomicFile(string path, string content) {
    string dir = Path.GetDirectoryName(path);
    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
    string tmp = path + ".tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8);
    File.WriteAllText(tmp, content, new UTF8Encoding(false));
    if (File.Exists(path)) {
      File.Replace(tmp, path, null, true);
    } else {
      File.Move(tmp, path);
    }
  }

  static bool TryReadProcessMeta(IntPtr hProc, out string createTime, out string imagePath, out bool alive) {
    createTime = "";
    imagePath = "";
    alive = false;
    if (hProc == IntPtr.Zero) return false;
    uint code;
    if (!GetExitCodeProcess(hProc, out code) || code != STILL_ACTIVE) return false;
    FILETIME ftCreate, ftExit, ftKernel, ftUser;
    if (!GetProcessTimes(hProc, out ftCreate, out ftExit, out ftKernel, out ftUser)) return false;
    createTime = FileTimeToUInt64(ftCreate).ToString();
    var sb = new StringBuilder(1024);
    int len = sb.Capacity;
    if (QueryFullProcessImageNameW(hProc, 0, sb, ref len)) {
      imagePath = sb.ToString(0, len);
    }
    alive = true;
    return true;
  }

  static int InspectPid(uint pid) {
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) {
      Console.WriteLine("{\"alive\":false,\"pid\":" + pid + "}");
      return 0;
    }
    try {
      string ct, img;
      bool alive;
      if (!TryReadProcessMeta(hProc, out ct, out img, out alive) || !alive) {
        Console.WriteLine("{\"alive\":false,\"pid\":" + pid + "}");
        return 0;
      }
      Console.WriteLine(string.Format(
        "{{\"alive\":true,\"pid\":{0},\"createTime\":\"{1}\",\"imagePath\":\"{2}\"}}",
        pid,
        EscapeJson(ct),
        EscapeJson(img)
      ));
      return 0;
    } finally {
      CloseHandle(hProc);
    }
  }

  static int LaunchInJob(string rawJobName, string cwd, string logPath, string metaOutPath, string[] cmdParts) {
    string jobName = NormalizeJobName(rawJobName);
    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, jobName);
    int jobErr = Marshal.GetLastWin32Error();
    if (hJob == IntPtr.Zero) {
      string errJson = string.Format("{{\"ok\":false,\"error\":\"CreateJobObjectW failed: {0}\"}}", jobErr);
      WriteAtomicFile(metaOutPath, errJson);
      return 125;
    }
    if (jobErr == ERROR_ALREADY_EXISTS) {
      CloseHandle(hJob);
      WriteAtomicFile(metaOutPath, "{\"ok\":false,\"error\":\"ERR_JOB_ALREADY_EXISTS\"}");
      return 124;
    }
    // Intentionally DO NOT set JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so parent :3323 reloads never kill ComfyUI.

    var sa = new SECURITY_ATTRIBUTES {
      nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
      lpSecurityDescriptor = IntPtr.Zero,
      bInheritHandle = true,
    };

    IntPtr hNul = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
    string logDir = Path.GetDirectoryName(logPath);
    if (!string.IsNullOrEmpty(logDir)) Directory.CreateDirectory(logDir);
    IntPtr hLog = CreateFileW(logPath, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
    if (hLog == new IntPtr(-1)) hLog = IntPtr.Zero;
    if (hLog != IntPtr.Zero) {
      long newPos;
      SetFilePointerEx(hLog, 0, out newPos, 2); // FILE_END = 2
    }

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = hNul;
    si.hStdOutput = hLog;
    si.hStdError = hLog;

    var quoted = new List<string>();
    for (int i = 0; i < cmdParts.Length; i++) quoted.Add(QuoteWin32Arg(cmdParts[i]));
    string cmdLine = string.Join(" ", quoted.ToArray());

    PROCESS_INFORMATION pi;
    bool ok = CreateProcessW(
      null,
      new StringBuilder(cmdLine),
      IntPtr.Zero,
      IntPtr.Zero,
      true,
      CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_NEW_CONSOLE,
      IntPtr.Zero,
      cwd,
      ref si,
      out pi
    );
    int spawnErr = Marshal.GetLastWin32Error();

    if (hNul != IntPtr.Zero && hNul != new IntPtr(-1)) CloseHandle(hNul);
    if (hLog != IntPtr.Zero && hLog != new IntPtr(-1)) CloseHandle(hLog);

    if (!ok) {
      CloseHandle(hJob);
      string errJson = string.Format("{{\"ok\":false,\"error\":\"CreateProcessW failed: {0}\"}}", spawnErr);
      WriteAtomicFile(metaOutPath, errJson);
      return 125;
    }

    bool assigned = AssignProcessToJobObject(hJob, pi.hProcess);
    if (!assigned) {
      int assignErr = Marshal.GetLastWin32Error();
      TerminateProcess(pi.hProcess, 1);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      CloseHandle(hJob);
      string errJson = string.Format("{{\"ok\":false,\"error\":\"AssignProcessToJobObject failed: {0}\"}}", assignErr);
      WriteAtomicFile(metaOutPath, errJson);
      return 125;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    string createTime = "";
    string imagePath = "";
    bool alive;
    TryReadProcessMeta(pi.hProcess, out createTime, out imagePath, out alive);
    string metaJson = string.Format(
      "{{\"ok\":true,\"pid\":{0},\"holderPid\":{1},\"createTime\":\"{2}\",\"jobName\":\"{3}\",\"imagePath\":\"{4}\"}}",
      pi.dwProcessId,
      System.Diagnostics.Process.GetCurrentProcess().Id,
      EscapeJson(createTime),
      EscapeJson(jobName),
      EscapeJson(imagePath)
    );
    WriteAtomicFile(metaOutPath, metaJson);

    // Keep hJob handle alive in this lightweight detached holder until child exits so OpenJobObjectW always works,
    // without setting KILL_ON_JOB_CLOSE so killing or replacing callers never disrupts ComfyUI.
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    CloseHandle(pi.hProcess);
    CloseHandle(hJob);
    return 0;
  }

  static int GracefulStop(uint pid, string expectedCreateTime, int timeoutMs) {
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
    if (hProc == IntPtr.Zero) return 0; // already exited
    try {
      string ct, img;
      bool alive;
      if (!TryReadProcessMeta(hProc, out ct, out img, out alive) || !alive) return 0;
      if (!string.IsNullOrEmpty(expectedCreateTime) && !string.Equals(ct, expectedCreateTime, StringComparison.Ordinal)) {
        Console.Error.WriteLine("ERR_PID_REUSED");
        return 3;
      }

      FreeConsole();
      if (AttachConsole(pid)) {
        SetConsoleCtrlHandler(IgnoreCtrlHandler, true);
        GenerateConsoleCtrlEvent(1 /* CTRL_BREAK_EVENT */, pid);
        GenerateConsoleCtrlEvent(0 /* CTRL_C_EVENT */, 0);
        System.Threading.Thread.Sleep(100);
        FreeConsole();
      }

      uint waitRes = WaitForSingleObject(hProc, (uint)Math.Max(200, timeoutMs));
      return waitRes == 0 ? 0 : 1; // 1 = still alive; caller must NOT auto-force-kill!
    } finally {
      CloseHandle(hProc);
    }
  }

  static int CheckInJob(string rawJobName, uint pid) {
    string jobName = NormalizeJobName(rawJobName);
    IntPtr hJob = OpenJobObjectW(JOB_OBJECT_QUERY, false, jobName);
    if (hJob == IntPtr.Zero) {
      Console.WriteLine("{\"inJob\":false}");
      return 0;
    }
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) {
      CloseHandle(hJob);
      Console.WriteLine("{\"inJob\":false}");
      return 0;
    }
    try {
      bool inJob = false;
      if (!IsProcessInJob(hProc, hJob, out inJob)) inJob = false;
      Console.WriteLine(inJob ? "{\"inJob\":true}" : "{\"inJob\":false}");
      return 0;
    } finally {
      CloseHandle(hProc);
      CloseHandle(hJob);
    }
  }

  static int TerminateJobVerified(string rawJobName, uint expectedPid, string expectedCreateTime) {
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, expectedPid);
    if (hProc == IntPtr.Zero) return 0; // already exited
    try {
      string ct, img;
      bool alive;
      if (!TryReadProcessMeta(hProc, out ct, out img, out alive) || !alive) return 0;
      if (!string.IsNullOrEmpty(expectedCreateTime) && !string.Equals(ct, expectedCreateTime, StringComparison.Ordinal)) {
        Console.Error.WriteLine("ERR_PID_REUSED");
        return 3;
      }

      string jobName = NormalizeJobName(rawJobName);
      IntPtr hJob = OpenJobObjectW(JOB_OBJECT_TERMINATE | JOB_OBJECT_QUERY, false, jobName);
      if (hJob == IntPtr.Zero) {
        Console.Error.WriteLine("ERR_JOB_NOT_FOUND");
        return 4;
      }
      bool verifiedInJob = false;
      try {
        if (!IsProcessInJob(hProc, hJob, out verifiedInJob) || !verifiedInJob) {
          Console.Error.WriteLine("ERR_NOT_IN_JOB");
          return 4;
        }
        TerminateJobObject(hJob, 1);
      } finally {
        CloseHandle(hJob);
      }
      if (WaitForSingleObject(hProc, 3000) == 0) return 0;

      // Fallback to verified TerminateProcess only after confirming PID + createTime + IsProcessInJob
      if (TryReadProcessMeta(hProc, out ct, out img, out alive) && alive &&
          (string.IsNullOrEmpty(expectedCreateTime) || string.Equals(ct, expectedCreateTime, StringComparison.Ordinal))) {
        TerminateProcess(hProc, 1);
        WaitForSingleObject(hProc, 3000);
      }
      return 0;
    } finally {
      CloseHandle(hProc);
    }
  }

  static int Main(string[] args) {
    try {
      if (args.Length >= 2 && args[0] == "--inspect") {
        uint pid;
        if (!uint.TryParse(args[1], out pid)) return 2;
        return InspectPid(pid);
      }
      if (args.Length >= 3 && args[0] == "--in-job") {
        uint pid;
        if (!uint.TryParse(args[2], out pid)) return 2;
        return CheckInJob(args[1], pid);
      }
      if (args.Length >= 7 && args[0] == "--launch") {
        string jobName = args[1];
        string cwd = args[2];
        string logPath = args[3];
        string metaOutPath = args[4];
        if (args[5] != "--") return 2;
        var parts = new string[args.Length - 6];
        Array.Copy(args, 6, parts, 0, parts.Length);
        return LaunchInJob(jobName, cwd, logPath, metaOutPath, parts);
      }
      if (args.Length >= 4 && args[0] == "--graceful") {
        uint pid;
        int timeoutMs;
        if (!uint.TryParse(args[1], out pid) || !int.TryParse(args[3], out timeoutMs)) return 2;
        return GracefulStop(pid, args[2], timeoutMs);
      }
      if (args.Length >= 4 && args[0] == "--terminate-job") {
        uint pid;
        if (!uint.TryParse(args[2], out pid)) return 2;
        return TerminateJobVerified(args[1], pid, args[3]);
      }
      Console.Error.WriteLine("ERR_USAGE");
      return 2;
    } catch (Exception ex) {
      Console.Error.WriteLine("ERR_JOB=" + ex.Message);
      return 125;
    }
  }
}
