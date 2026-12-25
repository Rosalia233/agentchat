using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

class AgentChatWinRoomSandbox {
  [StructLayout(LayoutKind.Sequential)]
  struct SID_AND_ATTRIBUTES {
    public IntPtr Sid;
    public uint Attributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct TOKEN_DEFAULT_DACL {
    public IntPtr DefaultDacl;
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

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr strSid);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertStringSidToSidW(string strSid, out IntPtr sid);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint rev, out IntPtr sd, IntPtr sdLen);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, uint len, out uint retLen);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, uint len);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint disCount, IntPtr sidsToDis, uint delPrivCount, IntPtr privsToDel, uint restCount, IntPtr sidsToRest, out IntPtr newToken);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr jobAttrs, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint len);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);

  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr h);

  [DllImport("kernel32.dll")]
  static extern IntPtr GetStdHandle(int n);

  [DllImport("kernel32.dll")]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);

  [DllImport("kernel32.dll")]
  static extern bool GetExitCodeProcess(IntPtr h, out uint code);

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);

  static string DeriveRoomGuardSidString(string roomId) {
    using (var sha = SHA256.Create()) {
      byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes("AgentChat.ComfyRoom.Guard.v2:" + (roomId ?? "")));
      return string.Format(
        "S-1-5-21-{0}-{1}-{2}-{3}",
        BitConverter.ToUInt32(h, 0),
        BitConverter.ToUInt32(h, 4),
        BitConverter.ToUInt32(h, 8),
        BitConverter.ToUInt32(h, 12)
      );
    }
  }

  static bool IsSyntheticForeignSid(string sidStr, string expectedRoomSid) {
    if (string.IsNullOrEmpty(sidStr)) return false;
    if (string.Equals(sidStr, expectedRoomSid, StringComparison.OrdinalIgnoreCase)) return false;
    if (!sidStr.StartsWith("S-1-5-21-", StringComparison.OrdinalIgnoreCase)) return false;
    try {
      var sid = new SecurityIdentifier(sidStr);
      sid.Translate(typeof(NTAccount));
      return false;
    } catch {
      return true;
    }
  }

  static void ClearExplicitChildAces(DirectorySecurity ds) {
    foreach (FileSystemAccessRule r in ds.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
      ds.RemoveAccessRuleSpecific(r);
    }
    ds.SetAccessRuleProtection(false, false);
  }

  static void ClearExplicitFileAces(FileSecurity fs) {
    foreach (FileSystemAccessRule r in fs.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
      fs.RemoveAccessRuleSpecific(r);
    }
    fs.SetAccessRuleProtection(false, false);
  }

  static void WalkResetInheritance(DirectoryInfo root) {
    FileSystemInfo[] entries;
    try {
      entries = root.GetFileSystemInfos("*", SearchOption.TopDirectoryOnly);
    } catch {
      return;
    }
    foreach (FileSystemInfo entry in entries) {
      if ((entry.Attributes & FileAttributes.ReparsePoint) != 0) continue;
      DirectoryInfo sub = entry as DirectoryInfo;
      if (sub != null) {
        try {
          DirectorySecurity subSec = sub.GetAccessControl(AccessControlSections.Access);
          ClearExplicitChildAces(subSec);
          sub.SetAccessControl(subSec);
        } catch {}
        WalkResetInheritance(sub);
      } else {
        FileInfo fi = entry as FileInfo;
        if (fi != null) {
          try {
            FileSecurity fSec = fi.GetAccessControl(AccessControlSections.Access);
            ClearExplicitFileAces(fSec);
            fi.SetAccessControl(fSec);
          } catch {}
        }
      }
    }
  }

  static void LockRoomDir(string dirPath, string guardSidStr) {
    var di = new DirectoryInfo(dirPath);
    if (!di.Exists) di.Create();
    DirectorySecurity initSec = di.GetAccessControl(AccessControlSections.Access);
    if (!initSec.AreAccessRulesProtected) {
      initSec.SetAccessRuleProtection(true, true);
      di.SetAccessControl(initSec);
    }
    DirectorySecurity sec = di.GetAccessControl(AccessControlSections.Access);
    sec.SetAccessRuleProtection(true, false);
    var removeSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "S-1-1-0",       // Everyone
      "S-1-5-4",       // Interactive
      "S-1-5-11",      // Authenticated Users
      "S-1-5-12",      // Restricted Code
      "S-1-5-32-545",  // BUILTIN\Users
      "S-1-15-2-1"     // ALL APPLICATION PACKAGES
    };
    var toPurge = new HashSet<string>(removeSids, StringComparer.OrdinalIgnoreCase);
    toPurge.Add(guardSidStr);
    foreach (FileSystemAccessRule r in sec.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
      string sidVal = r.IdentityReference.Value;
      if (removeSids.Contains(sidVal) || IsSyntheticForeignSid(sidVal, guardSidStr)) {
        toPurge.Add(sidVal);
      }
    }
    foreach (string sidVal in toPurge) {
      try { sec.PurgeAccessRules(new SecurityIdentifier(sidVal)); } catch {}
    }
    var curUser = WindowsIdentity.GetCurrent().User;
    var inheritFlags = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
    sec.AddAccessRule(new FileSystemAccessRule(curUser, FileSystemRights.FullControl, inheritFlags, PropagationFlags.None, AccessControlType.Allow));
    sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier("S-1-5-18"), FileSystemRights.FullControl, inheritFlags, PropagationFlags.None, AccessControlType.Allow));
    sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier("S-1-5-32-544"), FileSystemRights.FullControl, inheritFlags, PropagationFlags.None, AccessControlType.Allow));
    sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(guardSidStr), FileSystemRights.FullControl, inheritFlags, PropagationFlags.None, AccessControlType.Deny));
    di.SetAccessControl(sec);
    WalkResetInheritance(di);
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

  static string GetLogonSidStr(IntPtr token) {
    uint len = 0;
    GetTokenInformation(token, 2, IntPtr.Zero, 0, out len);
    if (len == 0) return null;
    IntPtr buf = Marshal.AllocHGlobal((int)len);
    try {
      if (!GetTokenInformation(token, 2, buf, len, out len)) return null;
      int count = Marshal.ReadInt32(buf);
      int offset = IntPtr.Size;
      int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
      for (int i = 0; i < count; i++) {
        var sa = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(IntPtr.Add(buf, offset + i * stride), typeof(SID_AND_ATTRIBUTES));
        if ((sa.Attributes & 0xC0000000) == 0xC0000000) {
          IntPtr p;
          if (ConvertSidToStringSidW(sa.Sid, out p)) {
            string s = Marshal.PtrToStringUni(p);
            LocalFree(p);
            return s;
          }
        }
      }
    } finally {
      Marshal.FreeHGlobal(buf);
    }
    return null;
  }

  static int RunInRoomSandbox(string roomId, string cwd, List<string> denyRoomIds, string cmdLineStr) {
    string myGuardSid = DeriveRoomGuardSidString(roomId);
    IntPtr curTok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x000F01FF, out curTok)) {
      Console.Error.WriteLine("ERR_OPEN_TOKEN=" + Marshal.GetLastWin32Error());
      return 125;
    }

    string me = WindowsIdentity.GetCurrent().User.Value;
    string logonSid = GetLogonSidStr(curTok);
    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    var candidates = new List<string>();
    Action<string> addCand = (sidStr) => {
      if (!string.IsNullOrEmpty(sidStr) && seen.Add(sidStr)) candidates.Add(sidStr);
    };

    // Include CurrentUser so CLIs keep read/exec access to %USERPROFILE%\.gemini/.claude/.codex
    // and their own creative workspace, while Explicit DENY Guard SIDs block peer rooms.
    addCand(me);
    if (denyRoomIds != null) {
      foreach (string rawPeer in denyRoomIds) {
        string peerId = (rawPeer ?? "").Trim();
        if (peerId.Length == 0 || string.Equals(peerId, roomId, StringComparison.OrdinalIgnoreCase)) continue;
        string peerGuard = DeriveRoomGuardSidString(peerId);
        if (string.Equals(peerGuard, myGuardSid, StringComparison.OrdinalIgnoreCase)) continue;
        addCand(peerGuard);
      }
    }
    string sentinelGuard = DeriveRoomGuardSidString("__peer_sentinel__");
    if (!string.Equals(sentinelGuard, myGuardSid, StringComparison.OrdinalIgnoreCase)) {
      addCand(sentinelGuard);
    }
    addCand("S-1-1-0");       // Everyone
    addCand("S-1-5-4");       // Interactive
    addCand("S-1-5-11");      // Authenticated Users
    addCand("S-1-5-12");      // Restricted Code
    addCand("S-1-5-32-545");  // BUILTIN\Users
    addCand(logonSid);

    var sidList = new List<IntPtr>();
    foreach (string s in candidates) {
      IntPtr sidPtr;
      if (ConvertStringSidToSidW(s, out sidPtr)) sidList.Add(sidPtr);
    }

    int stride = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
    IntPtr restArr = Marshal.AllocHGlobal(stride * sidList.Count);
    for (int i = 0; i < sidList.Count; i++) {
      Marshal.StructureToPtr(new SID_AND_ATTRIBUTES { Sid = sidList[i], Attributes = 0 }, IntPtr.Add(restArr, i * stride), false);
    }

    IntPtr newTok;
    // DISABLE_MAX_PRIVILEGE = 1
    if (!CreateRestrictedToken(curTok, 1, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)sidList.Count, restArr, out newTok)) {
      Console.Error.WriteLine("ERR_CREATE_RESTRICTED_TOKEN=" + Marshal.GetLastWin32Error());
      Marshal.FreeHGlobal(restArr);
      CloseHandle(curTok);
      return 125;
    }

    IntPtr ddSd = IntPtr.Zero;
    string sddl = string.Format("D:(A;;GA;;;{0})(A;;GA;;;SY)(A;;GA;;;S-1-5-12)", me);
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out ddSd, IntPtr.Zero)) {
      Console.Error.WriteLine("ERR_SDDL=" + Marshal.GetLastWin32Error());
      CloseHandle(newTok);
      CloseHandle(curTok);
      return 125;
    }
    bool pres, def;
    IntPtr dacl;
    if (GetSecurityDescriptorDacl(ddSd, out pres, out dacl, out def) && pres) {
      var tdd = new TOKEN_DEFAULT_DACL { DefaultDacl = dacl };
      IntPtr tddPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL)));
      Marshal.StructureToPtr(tdd, tddPtr, false);
      SetTokenInformation(newTok, 6, tddPtr, (uint)Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL))); // TokenDefaultDacl = 6
      Marshal.FreeHGlobal(tddPtr);
    }

    var pa = new SECURITY_ATTRIBUTES {
      nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
      lpSecurityDescriptor = ddSd,
      bInheritHandle = false
    };
    IntPtr paPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)));
    Marshal.StructureToPtr(pa, paPtr, false);

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.hStdInput = GetStdHandle(-10);
    si.hStdOutput = GetStdHandle(-11);
    si.hStdError = GetStdHandle(-12);

    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    if (hJob != IntPtr.Zero) {
      var jeli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      jeli.BasicLimitInformation.LimitFlags = 0x00002000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      int jsz = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr jptr = Marshal.AllocHGlobal(jsz);
      Marshal.StructureToPtr(jeli, jptr, false);
      SetInformationJobObject(hJob, 9, jptr, (uint)jsz); // JobObjectExtendedLimitInformation = 9
      Marshal.FreeHGlobal(jptr);
    }

    PROCESS_INFORMATION pi;
    // CREATE_SUSPENDED (0x4) | CREATE_NO_WINDOW (0x08000000)
    bool ok = CreateProcessAsUserW(
      newTok,
      null,
      new StringBuilder(cmdLineStr),
      paPtr,
      paPtr,
      true,
      0x08000004,
      IntPtr.Zero,
      cwd,
      ref si,
      out pi
    );
    int spawnErr = Marshal.GetLastWin32Error();
    Marshal.FreeHGlobal(paPtr);
    Marshal.FreeHGlobal(restArr);

    if (!ok) {
      Console.Error.WriteLine("ERR_SPAWN=" + spawnErr);
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
      CloseHandle(newTok);
      CloseHandle(curTok);
      return 125;
    }

    if (hJob != IntPtr.Zero) {
      AssignProcessToJobObject(hJob, pi.hProcess);
    }
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code = 0;
    GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    if (hJob != IntPtr.Zero) CloseHandle(hJob);
    CloseHandle(newTok);
    CloseHandle(curTok);
    return (int)code;
  }

  static int Main(string[] args) {
    try {
      if (args.Length >= 3 && args[0] == "--lock") {
        string guardSid = DeriveRoomGuardSidString(args[1]);
        LockRoomDir(args[2], guardSid);
        Console.WriteLine(guardSid);
        return 0;
      }
      if (args.Length >= 5 && args[0] == "--run") {
        string roomId = args[1];
        string cwd = args[2];
        int idx = 3;
        bool verbatimTail = false;
        var denyRoomIds = new List<string>();
        while (idx < args.Length) {
          if (args[idx] == "--verbatim") {
            verbatimTail = true;
            idx++;
            continue;
          }
          if (args[idx] == "--deny-room") {
            if (idx + 1 >= args.Length) {
              Console.Error.WriteLine("ERR_USAGE: --deny-room requires value");
              return 2;
            }
            denyRoomIds.Add(args[idx + 1]);
            idx += 2;
            continue;
          }
          if (args[idx] == "--") break;
          Console.Error.WriteLine("ERR_USAGE: unexpected option " + args[idx]);
          return 2;
        }
        if (idx >= args.Length || args[idx] != "--" || idx + 1 >= args.Length) {
          Console.Error.WriteLine("ERR_USAGE: --run <roomId> <cwd> [--deny-room <peerId>]... [--verbatim] -- <exe> [args...]");
          return 2;
        }
        idx++;
        string cmdLineStr;
        if (verbatimTail) {
          var parts = new List<string>();
          parts.Add(QuoteWin32Arg(args[idx]));
          for (int i = idx + 1; i < args.Length; i++) parts.Add(args[i]);
          cmdLineStr = string.Join(" ", parts.ToArray());
        } else {
          var parts = new List<string>();
          for (int i = idx; i < args.Length; i++) parts.Add(QuoteWin32Arg(args[i]));
          cmdLineStr = string.Join(" ", parts.ToArray());
        }
        return RunInRoomSandbox(roomId, cwd, denyRoomIds, cmdLineStr);
      }
      Console.Error.WriteLine("ERR_USAGE");
      return 2;
    } catch (Exception ex) {
      Console.Error.WriteLine("ERR_SANDBOX=" + ex.GetType().Name + ": " + ex.Message);
      return 125;
    }
  }
}
