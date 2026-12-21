/**
 * The decoy's filesystem: a small, read-only, in-memory tree that looks like an Ubuntu 24.04 web
 * server. Nothing here touches the real disk. The secrets in it are canaries: obviously fake values
 * that are useless anywhere (the AWS-looking key is assembled at start-up so no scanner mistakes
 * this source file for one holding a key).
 */
import { PRIVATE_IP } from "./system-info.js";

export interface FakeFile {
  readonly kind: "file";
  readonly content: string;
  readonly mode: string;
  readonly owner: string;
}

export interface FakeDir {
  readonly kind: "dir";
  readonly mode: string;
  readonly owner: string;
}

export type FakeNode = FakeFile | FakeDir;

/** Canary values planted in the fake secrets; seeing them anywhere means someone read the decoy. */
export const CANARY_DB_PASSWORD = "canary-db-password-not-real";
export const CANARY_AWS_KEY_ID = ["AKIA", "CANARY", "0000000000"].join("");
export const CANARY_AWS_SECRET = ["canary", "not", "a", "real", "secret", "0000000000000"].join(
  "/",
);

function passwd(): string {
  return [
    "root:x:0:0:root:/root:/bin/bash",
    "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
    "bin:x:2:2:bin:/bin:/usr/sbin/nologin",
    "sys:x:3:3:sys:/dev:/usr/sbin/nologin",
    "www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin",
    "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
    "systemd-network:x:998:998:systemd Network Management:/:/usr/sbin/nologin",
    "messagebus:x:101:102::/nonexistent:/usr/sbin/nologin",
    "sshd:x:102:65534::/run/sshd:/usr/sbin/nologin",
    "ubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash",
    "deploy:x:1001:1001:,,,:/home/deploy:/bin/bash",
    "mysql:x:103:105:MySQL Server,,,:/nonexistent:/bin/false",
    "",
  ].join("\n");
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Lantern Print Co.</title><link rel="stylesheet" href="/assets/style.css"></head>
<body>
<h1>Lantern Print Co.</h1>
<p>Same-day printing for students. Upload your PDF, pick it up on campus.</p>
<a href="/about.html">About us</a>
</body>
</html>
`;

function osRelease(): string {
  return [
    'PRETTY_NAME="Ubuntu 24.04.1 LTS"',
    'NAME="Ubuntu"',
    'VERSION_ID="24.04"',
    'VERSION="24.04.1 LTS (Noble Numbat)"',
    "VERSION_CODENAME=noble",
    "ID=ubuntu",
    "ID_LIKE=debian",
    'HOME_URL="https://www.ubuntu.com/"',
    'SUPPORT_URL="https://help.ubuntu.com/"',
    'BUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"',
    'PRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"',
    "UBUNTU_CODENAME=noble",
    "LOGO=ubuntu-logo",
    "",
  ].join("\n");
}

function cpuinfo(): string {
  const core = (n: number): string =>
    [
      `processor\t: ${String(n)}`,
      "vendor_id\t: GenuineIntel",
      "cpu family\t: 6",
      "model\t\t: 85",
      "model name\t: Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz",
      "cpu MHz\t\t: 2499.998",
      "cache size\t: 36608 KB",
      "cpu cores\t: 2",
      "flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov",
      "",
    ].join("\n");
  return `${core(0)}\n${core(1)}`;
}

function appEnv(): string {
  return [
    "NODE_ENV=production",
    "PORT=8080",
    "DB_HOST=10.0.4.20",
    "DB_USER=lantern_app",
    `DB_PASSWORD=${CANARY_DB_PASSWORD}`,
    `AWS_ACCESS_KEY_ID=${CANARY_AWS_KEY_ID}`,
    `AWS_SECRET_ACCESS_KEY=${CANARY_AWS_SECRET}`,
    "S3_BUCKET=lantern-uploads-prod",
    "",
  ].join("\n");
}

function awsCredentials(): string {
  return [
    "[default]",
    `aws_access_key_id = ${CANARY_AWS_KEY_ID}`,
    `aws_secret_access_key = ${CANARY_AWS_SECRET}`,
    "region = eu-west-1",
    "",
  ].join("\n");
}

const BASH_HISTORY = [
  "apt update && apt upgrade -y",
  "systemctl status nginx",
  "cd /home/deploy/app",
  "git pull",
  "npm ci --omit=dev",
  "systemctl restart lantern",
  "tail -f /var/log/nginx/access.log",
  "df -h",
  "exit",
  "",
].join("\n");

const AUTH_LOG = [
  "Dec 21 06:25:01 HOST CRON[20211]: pam_unix(cron:session): session opened for user root(uid=0) by root(uid=0)",
  "Dec 21 06:25:01 HOST CRON[20211]: pam_unix(cron:session): session closed for user root",
  "Dec 21 09:14:22 HOST sshd[20532]: Accepted publickey for deploy from 10.0.4.17 port 50122 ssh2: ED25519 SHA256:3QJ0bW2x1qJmZ9yE0xq0Yb3n8lE1c3mNw9kq2rL4sTg",
  "Dec 21 09:14:22 HOST sshd[20532]: pam_unix(sshd:session): session opened for user deploy(uid=1001) by deploy(uid=0)",
  "",
].join("\n");

const NGINX_ACCESS = [
  '10.0.4.5 - - [21/Dec/2026:09:12:01 +0000] "GET / HTTP/1.1" 200 412 "-" "ELB-HealthChecker/2.0"',
  '10.0.4.5 - - [21/Dec/2026:09:12:31 +0000] "GET / HTTP/1.1" 200 412 "-" "ELB-HealthChecker/2.0"',
  "",
].join("\n");

const dir = (owner = "root", mode = "drwxr-xr-x"): FakeDir => ({ kind: "dir", mode, owner });
const file = (content: string, owner = "root", mode = "-rw-r--r--"): FakeFile => ({
  kind: "file",
  content,
  mode,
  owner,
});

/** Builds the tree for one fake machine. Pure. */
export function buildFakeFs(hostname: string): ReadonlyMap<string, FakeNode> {
  const entries: [string, FakeNode][] = [
    ["/", dir()],
    ...["/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/opt", "/proc", "/run", "/sbin"].map(
      (p): [string, FakeNode] => [p, dir()],
    ),
    ...["/srv", "/sys", "/usr", "/usr/bin", "/usr/local", "/var", "/var/lib", "/var/www"].map(
      (p): [string, FakeNode] => [p, dir()],
    ),
    ["/tmp", dir("root", "drwxrwxrwt")],
    ["/etc/os-release", file(osRelease())],
    ["/etc/hostname", file(`${hostname}\n`)],
    [
      "/etc/hosts",
      file(`127.0.0.1 localhost\n127.0.1.1 ${hostname}\n${PRIVATE_IP} ${hostname}.internal\n`),
    ],
    ["/etc/passwd", file(passwd())],
    [
      "/etc/shadow",
      file("root:*:19800:0:99999:7:::\ndeploy:!:19800:0:99999:7:::\n", "root", "-rw-r-----"),
    ],
    ["/etc/issue", file("Ubuntu 24.04.1 LTS \\n \\l\n\n")],
    ["/etc/nginx", dir()],
    [
      "/etc/nginx/nginx.conf",
      file("user www-data;\nworker_processes auto;\ninclude /etc/nginx/sites-enabled/*;\n"),
    ],
    ["/proc/cpuinfo", file(cpuinfo(), "root", "-r--r--r--")],
    [
      "/proc/version",
      file(
        "Linux version 6.8.0-49-generic (buildd@lcy02-amd64-103) (x86_64-linux-gnu-gcc-13 (Ubuntu 13.2.0-23ubuntu4) 13.2.0) #49-Ubuntu SMP PREEMPT_DYNAMIC Mon Nov  4 02:06:24 UTC 2024\n",
        "root",
        "-r--r--r--",
      ),
    ],
    [
      "/proc/meminfo",
      file(
        "MemTotal:        4005484 kB\nMemFree:         1912344 kB\nMemAvailable:    3080112 kB\n",
        "root",
        "-r--r--r--",
      ),
    ],
    ["/var/www/html", dir("www-data")],
    ["/var/www/html/index.html", file(INDEX_HTML, "www-data")],
    [
      "/var/www/html/about.html",
      file("<!doctype html><title>About</title><p>Printing since 2019.</p>\n", "www-data"),
    ],
    ["/var/www/html/assets", dir("www-data")],
    [
      "/var/www/html/assets/style.css",
      file("body { font-family: sans-serif; margin: 2rem; }\n", "www-data"),
    ],
    ["/var/log", dir("root", "drwxrwxr-x")],
    ["/var/log/auth.log", file(AUTH_LOG.replaceAll("HOST", hostname), "syslog", "-rw-r-----")],
    [
      "/var/log/syslog",
      file(
        `Dec 21 09:00:01 ${hostname} systemd[1]: Started lantern.service - Lantern web app.\n`,
        "syslog",
        "-rw-r-----",
      ),
    ],
    ["/var/log/nginx", dir()],
    ["/var/log/nginx/access.log", file(NGINX_ACCESS, "www-data", "-rw-r-----")],
    ["/home/ubuntu", dir("ubuntu", "drwxr-x---")],
    ["/home/deploy", dir("deploy", "drwxr-x---")],
    ["/home/deploy/app", dir("deploy")],
    ["/home/deploy/app/.env", file(appEnv(), "deploy", "-rw-------")],
    [
      "/home/deploy/app/package.json",
      file(
        '{\n  "name": "lantern-web",\n  "version": "2.3.1",\n  "main": "server.js"\n}\n',
        "deploy",
      ),
    ],
    [
      "/home/deploy/app/server.js",
      file("const app = require('./app');\napp.listen(process.env.PORT);\n", "deploy"),
    ],
    ["/root", dir("root", "drwx------")],
    ["/root/.ssh", dir("root", "drwx------")],
    ["/root/.ssh/authorized_keys", file("", "root", "-rw-------")],
    ["/root/.aws", dir("root", "drwxr-xr-x")],
    ["/root/.aws/credentials", file(awsCredentials(), "root", "-rw-------")],
    ["/root/.bash_history", file(BASH_HISTORY, "root", "-rw-------")],
    ["/root/.bashrc", file("# ~/.bashrc: executed by bash(1) for non-login shells.\n")],
    ["/root/.profile", file("# ~/.profile: executed by Bourne-compatible login shells.\n")],
  ];
  return new Map(entries);
}

/**
 * Resolves `path` against `cwd` (and `~` against `home`): `.` and `..` handled, repeated slashes
 * collapsed. Pure, no regular expressions.
 */
export function resolvePath(path: string, cwd: string, home: string): string {
  let raw = path;
  if (raw === "~" || raw.startsWith("~/")) raw = home + raw.slice(1);
  const start = raw.startsWith("/") ? [] : cwd.split("/");
  const parts: string[] = [];
  for (const part of [...start, ...raw.split("/")]) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** The names directly inside `dirPath`, sorted. */
export function listDir(fs: ReadonlyMap<string, FakeNode>, dirPath: string): string[] {
  const prefix = dirPath === "/" ? "/" : `${dirPath}/`;
  const names: string[] = [];
  for (const path of fs.keys()) {
    if (path === dirPath || !path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (rest !== "" && !rest.includes("/")) names.push(rest);
  }
  return names.sort((a, b) => a.localeCompare(b));
}
