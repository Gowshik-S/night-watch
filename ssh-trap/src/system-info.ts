/**
 * Fixed system facts and the output of the "what is this machine" commands (uname, ps, w, df,
 * free, ip, ifconfig, uptime), as an Ubuntu 24.04 cloud VM would print them. Pure.
 */
/** The fake machine's private address, shown only inside the decoy (also in its /etc/hosts). */
export const PRIVATE_IP = "10.0.4.12"; // NOSONAR typescript:S1313 fake address shown inside the decoy
export const KERNEL_RELEASE = "6.8.0-49-generic";
const KERNEL_VERSION = "#49-Ubuntu SMP PREEMPT_DYNAMIC Mon Nov  4 02:06:24 UTC 2024";
/** How long the fake machine has been up when the decoy starts. */
export const FAKE_UPTIME_MS = (37 * 24 * 60 + 4 * 60 + 12) * 60 * 1000;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const two = (n: number): string => String(n).padStart(2, "0");

/** `HH:MM:SS` in UTC. */
export function clockTime(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

/** Like `date`: `Sun Dec 22 03:14:07 UTC 2026`. */
export function unixDate(ms: number): string {
  const d = new Date(ms);
  const day = String(d.getUTCDate()).padStart(2, " ");
  return `${DAYS[d.getUTCDay()] ?? "Sun"} ${MONTHS[d.getUTCMonth()] ?? "Jan"} ${day} ${clockTime(ms)} UTC ${String(d.getUTCFullYear())}`;
}

export function unameAll(hostname: string): string {
  return `Linux ${hostname} ${KERNEL_RELEASE} ${KERNEL_VERSION} x86_64 x86_64 x86_64 GNU/Linux`;
}

/** `uname` with its flags (`-a`, `-r`, `-n`, `-m`, `-s`, `-o`, `-v`). */
export function uname(flags: string, hostname: string): string {
  if (flags.includes("a")) return unameAll(hostname);
  const parts: string[] = [];
  if (flags === "" || flags.includes("s")) parts.push("Linux");
  if (flags.includes("n")) parts.push(hostname);
  if (flags.includes("r")) parts.push(KERNEL_RELEASE);
  if (flags.includes("v")) parts.push(KERNEL_VERSION);
  if (flags.includes("m")) parts.push("x86_64");
  if (flags.includes("o")) parts.push("GNU/Linux");
  return parts.join(" ");
}

/** The `up 37 days,  4:12` part of uptime and w. */
export function upFor(nowMs: number, bootMs: number): string {
  const minutes = Math.max(0, Math.floor((nowMs - bootMs) / 60_000));
  const days = Math.floor(minutes / 1440);
  const rest = minutes % 1440;
  const hm = `${String(Math.floor(rest / 60)).padStart(2, " ")}:${two(rest % 60)}`;
  return days > 0 ? `up ${String(days)} days, ${hm}` : `up ${hm}`;
}

export function uptime(nowMs: number, bootMs: number): string {
  return ` ${clockTime(nowMs)} ${upFor(nowMs, bootMs)},  1 user,  load average: 0.08, 0.03, 0.01`;
}

/** The one logged-in user, as `w` and `who` show it. */
export interface LoginInfo {
  readonly user: string;
  readonly from: string;
  readonly loginMs: number;
}

export function w(nowMs: number, bootMs: number, login: LoginInfo): string {
  const at = clockTime(login.loginMs).slice(0, 5);
  return [
    uptime(nowMs, bootMs),
    "USER     TTY      FROM             LOGIN@   IDLE   JCPU   PCPU WHAT",
    `${login.user.slice(0, 8).padEnd(8)} pts/0    ${login.from.slice(0, 16).padEnd(16)} ${at}    0.00s  0.02s  0.00s w`,
  ].join("\n");
}

export function who(login: LoginInfo): string {
  const d = new Date(login.loginMs).toISOString();
  return `${login.user.slice(0, 8).padEnd(8)} pts/0        ${d.slice(0, 10)} ${d.slice(11, 16)} (${login.from})`;
}

const PROCESSES = [
  ["root", 1, "0.3", "167744", "13184", "?", "Ss", "/sbin/init"],
  ["root", 412, "0.4", "48188", "16052", "?", "S<s", "/usr/lib/systemd/systemd-journald"],
  ["root", 655, "0.1", "11088", "4864", "?", "Ss", "/usr/sbin/cron -f -P"],
  ["syslog", 681, "0.1", "222508", "5248", "?", "Ssl", "/usr/sbin/rsyslogd -n -iNONE"],
  [
    "root",
    702,
    "0.2",
    "12020",
    "7936",
    "?",
    "Ss",
    "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups",
  ],
  [
    "root",
    731,
    "0.0",
    "55228",
    "1536",
    "?",
    "Ss",
    "nginx: master process /usr/sbin/nginx -g daemon on;",
  ],
  ["www-data", 733, "0.1", "55900", "5632", "?", "S", "nginx: worker process"],
  ["www-data", 734, "0.1", "55900", "5632", "?", "S", "nginx: worker process"],
  ["deploy", 1190, "2.1", "1021444", "86412", "?", "Ssl", "node /home/deploy/app/server.js"],
  ["mysql", 1204, "9.8", "1789532", "393216", "?", "Ssl", "/usr/sbin/mysqld"],
] as const;

/** `ps` (short) or `ps aux` / `ps -ef` (long). */
export function ps(long: boolean, user: string): string {
  if (!long)
    return [
      "    PID TTY          TIME CMD",
      "  21877 pts/0    00:00:00 bash",
      "  21901 pts/0    00:00:00 ps",
    ].join("\n");
  const rows = PROCESSES.map(
    ([who, pid, mem, vsz, rss, tty, stat, cmd]) =>
      `${who.padEnd(8)} ${String(pid).padStart(7)}  0.0  ${mem} ${vsz.padStart(7)} ${rss.padStart(6)} ${tty.padEnd(8)} ${stat.padEnd(4)} Nov15   0:41 ${cmd}`,
  );
  return [
    "USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND",
    ...rows,
    `${user.slice(0, 8).padEnd(8)}   21877  0.0  0.1   9056  5376 pts/0    Ss   03:13   0:00 -bash`,
    `${user.slice(0, 8).padEnd(8)}   21901  0.0  0.1  11316  4608 pts/0    R+   03:14   0:00 ps aux`,
  ].join("\n");
}

export const DF_H = [
  "Filesystem      Size  Used Avail Use% Mounted on",
  "tmpfs           392M  1.1M  391M   1% /run",
  "/dev/root        39G   16G   23G  41% /",
  "tmpfs           2.0G     0  2.0G   0% /dev/shm",
  "tmpfs           5.0M     0  5.0M   0% /run/lock",
  "/dev/xvda15     105M  6.1M   99M   6% /boot/efi",
  "tmpfs           392M   12K  392M   1% /run/user/0",
].join("\n");

const DF_K = [
  "Filesystem     1K-blocks     Used Available Use% Mounted on",
  "tmpfs             400548     1124    399424   1% /run",
  "/dev/root       40453564 16602320  23834860  41% /",
  "tmpfs            2002740        0   2002740   0% /dev/shm",
  "tmpfs               5120        0      5120   0% /run/lock",
  "/dev/xvda15       106832     6250    100582   6% /boot/efi",
  "tmpfs             400548       12    400536   1% /run/user/0",
].join("\n");

export function df(human: boolean): string {
  return human ? DF_H : DF_K;
}

/** `free` in kB, `-m` in MiB, `-h` in human units. */
export function free(flags: string): string {
  const head = "               total        used        free      shared  buff/cache   available";
  if (flags.includes("h"))
    return [
      head,
      "Mem:           3.8Gi       903Mi       1.8Gi       1.0Mi       1.3Gi       2.9Gi",
      "Swap:             0B          0B          0B",
    ].join("\n");
  if (flags.includes("m"))
    return [
      head,
      "Mem:            3911         903        1867           1        1371        3008",
      "Swap:              0           0           0",
    ].join("\n");
  return [
    head,
    "Mem:         4005484      925448     1912344        1064     1404268     3080112",
    "Swap:              0           0           0",
  ].join("\n");
}

export const IP_ADDR = [
  "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000",
  "    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00",
  "    inet 127.0.0.1/8 scope host lo",
  "       valid_lft forever preferred_lft forever",
  "    inet6 ::1/128 scope host noprefixroute",
  "       valid_lft forever preferred_lft forever",
  "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 9001 qdisc mq state UP group default qlen 1000",
  "    link/ether 0a:3f:6c:21:9e:b5 brd ff:ff:ff:ff:ff:ff",
  `    inet ${PRIVATE_IP}/24 metric 100 brd 10.0.4.255 scope global dynamic eth0`,
  "       valid_lft 2614sec preferred_lft 2614sec",
  "    inet6 fe80::83f:6cff:fe21:9eb5/64 scope link",
  "       valid_lft forever preferred_lft forever",
].join("\n");

export const IP_ROUTE = [
  "default via 10.0.4.1 dev eth0 proto dhcp src 10.0.4.12 metric 100",
  "10.0.4.0/24 dev eth0 proto kernel scope link src 10.0.4.12 metric 100",
].join("\n");

export const IFCONFIG = [
  "eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 9001",
  `        inet ${PRIVATE_IP}  netmask 255.255.255.0  broadcast 10.0.4.255`,
  "        inet6 fe80::83f:6cff:fe21:9eb5  prefixlen 64  scopeid 0x20<link>",
  "        ether 0a:3f:6c:21:9e:b5  txqueuelen 1000  (Ethernet)",
  "        RX packets 18843210  bytes 9622137715 (9.6 GB)",
  "        TX packets 15119877  bytes 7713418230 (7.7 GB)",
  "",
  "lo: flags=73<UP,LOOPBACK,RUNNING>  mtu 65536",
  "        inet 127.0.0.1  netmask 255.0.0.0",
  "        inet6 ::1  prefixlen 128  scopeid 0x10<host>",
  "        loop  txqueuelen 1000  (Local Loopback)",
].join("\n");

/** The Ubuntu 24.04 login message (MOTD) and the "Last login" line. */
export function motd(nowMs: number, lastLoginMs: number): string {
  return [
    `Welcome to Ubuntu 24.04.1 LTS (GNU/Linux ${KERNEL_RELEASE} x86_64)`,
    "",
    " * Documentation:  https://help.ubuntu.com",
    " * Management:     https://landscape.canonical.com",
    " * Support:        https://ubuntu.com/pro",
    "",
    ` System information as of ${unixDate(nowMs)}`,
    "",
    "  System load:  0.08               Processes:             118",
    "  Usage of /:   41.3% of 38.58GB   Users logged in:       0",
    `  Memory usage: 23%                IPv4 address for eth0: ${PRIVATE_IP}`,
    "  Swap usage:   0%",
    "",
    "Expanded Security Maintenance for Applications is not enabled.",
    "",
    "0 updates can be applied immediately.",
    "",
    `Last login: ${unixDate(lastLoginMs).replace(" UTC", "")} from 10.0.4.17`,
    "",
  ].join("\n");
}
