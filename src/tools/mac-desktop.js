import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
// Read the console even from an SSH/daemon session. Never interpolate caller
// input or expose the raw registry (it includes account and session data).
const READ_CONSOLE = "/usr/sbin/ioreg -n Root -d1 -a | /usr/bin/plutil -extract IOConsoleUsers json -o - -";

export function macConsoleState(users, uid) {
  if (!Array.isArray(users) || !Number.isInteger(uid)) return "unknown";
  const active = users.filter((row) => row?.kCGSSessionOnConsoleKey === true);
  if (!active.length && users.every((row) => row?.kCGSSessionOnConsoleKey === false)) return "inactive";
  if (active.length !== 1) return "unknown";
  const session = active[0];
  if (!Number.isInteger(session.kCGSSessionUserIDKey)) return "unknown";
  if (session.kCGSSessionUserIDKey !== uid || session.kCGSessionLoginDoneKey === false) return "inactive";
  if (session.CGSSessionScreenIsLocked === true) return "locked";
  // macOS can remove the lock flag on unlock. Only accept that convention
  // for a completed login belonging to the current process user.
  if (session.kCGSessionLoginDoneKey !== true) return "unknown";
  return session.CGSSessionScreenIsLocked === false || !Object.hasOwn(session, "CGSSessionScreenIsLocked")
    ? "unlocked" : "unknown";
}

export async function readMacDesktop({ run = exec, uid = process.getuid?.() } = {}) {
  try {
    const { stdout } = await run("/bin/sh", ["-c", READ_CONSOLE], {
      timeout: 2000,
      maxBuffer: 256 * 1024,
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    return { state: macConsoleState(JSON.parse(stdout), uid), automaticUnlock: false };
  } catch {
    return { state: "unknown", automaticUnlock: false };
  }
}

export async function requireMacDesktop(read = readMacDesktop) {
  const { state } = await read();
  if (state === "unlocked") return;
  const [issue, nextStep] = state === "locked"
    ? ["MAC_SCREEN_LOCKED", "Unlock the Mac locally, then retry the desktop operation."]
    : state === "inactive"
      ? ["MAC_SESSION_INACTIVE", "Switch to the Mac user running LocalMCP and log in locally."]
      : ["MAC_SESSION_UNKNOWN", "Check the local console session and retry computer_status."];
  throw Object.assign(new Error(issue + ": " + nextStep), { code: issue, issue, nextStep });
}
