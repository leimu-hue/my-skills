#!/usr/bin/env node
/**
 * sync-skills.mjs —— Skill 拉取 + 软连接管理
 *
 * 命令：pull（git 仓库或 npx 安装器）/ link / unlink / status / agents / all
 * 零依赖，仅用 Node 内置模块；Windows 上自动用 junction。
 * 详细说明见 README.md，或 `node sync-skills.mjs help [命令]`。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const LINK_TYPE = WIN ? 'junction' : 'dir';
const CACHE = '.skills-cache';
const NPX_PATHS = '.agents/skills'; // npx 安装器默认落地位置

// 内置 Agent 预设（均为用户级目录）
const AGENTS = {
  claude: '~/.claude/skills',
  codex: '~/.codex/skills',
  pi: '~/.pi/agent/skills',
  agents: '~/.agents/skills',
  opencode: '~/.config/opencode/skill',
  cursor: '~/.cursor/skills',
  gemini: '~/.gemini/skills',
  windsurf: '~/.codeium/windsurf/skills',
  copilot: '~/.copilot/skills',
};

// ---------- 输出 ----------
const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};
const log = (m = '') => console.log(m);
const say = (color, icon, m) => console.log(`${color}${icon}${C.reset} ${m}`);
const info = (m) => say(C.cyan, 'ℹ', m);
const ok = (m) => say(C.green, '✔', m);
const warn = (m) => say(C.yellow, '⚠', m);
const fail = (m) => console.error(`${C.red}✖${C.reset} ${m}`);

// ---------- 通用工具 ----------
const uniq = (a) => [...new Set(a)];
const exists = (p) => fs.existsSync(p);
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const realpath = (p) => { try { return fs.realpathSync(p); } catch { return ''; } };
const slash = (p) => p.replace(/\\/g, '/');
const relPath = (from, to) => slash(path.relative(from, to));

function expandTilde(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  return /^~[/\\]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p;
}
const resolvePath = (p, base = process.cwd()) => path.resolve(base, expandTilde(p));

/** 逗号分隔字符串 / 数组 / 单值 -> 数组 */
function toList(v) {
  if (v == null || v === false) return [];
  return (Array.isArray(v) ? v : [v])
    .flatMap((x) => (typeof x === 'string' ? x.split(',') : [x]))
    .map((s) => String(s).trim())
    .filter(Boolean);
}

/** 命令字符串 -> token 数组（支持 "..." 与 '...'） */
function toArgs(v) {
  if (v == null || v === false) return [];
  if (Array.isArray(v)) return v.map(String);
  const out = [];
  for (const m of String(v).matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** 交给 shell 执行时按平台给单个参数加引号 */
function shellQuote(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[\s"'`$&|<>^()%;*?=#~[\]{}]/.test(s)) return s;
  return WIN ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 去掉 ANSI 控制符，把回车刷屏拆成独立行 */
const cleanOutput = (t) => String(t).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function ensureBin(bin, hint) {
  const r = spawnSync(`${bin} --version`, { shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) { fail(hint); process.exit(1); }
}

// ---------- 参数与配置 ----------
/** 解析参数；重复出现的 flag 会累积成数组 */
function parseArgs(argv) {
  const opts = { _: [] };
  const put = (k, v) => { opts[k] = opts[k] === undefined ? v : [].concat(opts[k], v); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opts._.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-') || /^-\d/.test(a)) { opts._.push(a); continue; }
    const next = argv[i + 1];
    const hasVal = next !== undefined && !next.startsWith('-');
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) put(a.slice(2, eq), a.slice(eq + 1));
      else if (hasVal) { put(a.slice(2), next); i++; }
      else put(a.slice(2), true);
    } else if (a === '-c' && hasVal) { put('c', next); i++; }
    else for (const ch of a.slice(1)) put(ch, true);
  }
  return opts;
}

const DEFAULT_CONFIG = 'skills.config.json';

function loadConfig(p) {
  const file = resolvePath(p || DEFAULT_CONFIG, ROOT);
  if (!exists(file)) { fail(`找不到配置文件：${file}`); process.exit(1); }
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`配置文件解析失败：${file}\n${e.message}`); process.exit(1); }
  return {
    ...cfg,
    __file: file,
    __dir: path.dirname(file),
    sources: (cfg.sources || []).filter((s) => s.enabled !== false),
    links: cfg.links || [],
  };
}

// ---------- pull ----------
/** 递归找出含 SKILL.md 的技能目录（跟进软链，用真实路径防环） */
function findSkills(root) {
  const out = [];
  const seen = new Set();
  const walk = (dir) => {
    const real = realpath(dir);
    if (!real || seen.has(real)) return;
    seen.add(real);
    if (exists(path.join(dir, 'SKILL.md'))) { out.push(dir); return; }
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (it.name.startsWith('.') || (!it.isDirectory() && !it.isSymbolicLink())) continue;
      walk(path.join(dir, it.name));
    }
  };
  walk(root);
  return out;
}

/** paths -> [{ path, as }] */
const toEntries = (paths) => (paths || []).map((p) => {
  const raw = slash(String(typeof p === 'string' ? p : p.path || ''));
  return { path: raw, as: (p && p.as) || path.basename(raw) };
}).filter((e) => e.path);

const isNpx = (src) => toArgs(src.npx).length > 0;

/** 构造 `npx -y ...` 命令行；写成完整 `npx xxx` 时去掉重复前缀 */
function npxCommand(src) {
  let tokens = toArgs(src.npx);
  if (/^npx(\.(cmd|ps1|bat))?$/i.test(tokens[0] || '')) tokens = tokens.slice(1);
  return ['npx', '-y', ...tokens, ...toArgs(src.args)].map(shellQuote).join(' ');
}

/** 在 workDir 里跑 npx 安装器；失败返回 false */
function runNpx(src, workDir, label) {
  ensureBin('npx', '未找到 npx，请先安装 Node.js 并确保 npx 在 PATH 中。');
  fs.rmSync(workDir, { recursive: true, force: true }); // 每次干净重装，避免残留旧技能
  fs.mkdirSync(workDir, { recursive: true });
  const cmd = npxCommand(src);
  info(`[${label}] 执行：${cmd}`);
  const env = { ...process.env, ...(src.env && typeof src.env === 'object' ? src.env : {}) };
  const r = spawnSync(cmd, { shell: true, cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.error) { fail(`[${label}] 执行失败：${r.error.message}`); return false; }
  if (r.status === 0) return true;

  const lines = cleanOutput(`${r.stdout || ''}\n${r.stderr || ''}`).split('\n').map((s) => s.trim()).filter(Boolean);
  fail(`[${label}] npx 安装失败（退出码 ${r.status ?? '未知'}）${lines.length ? '，输出如下：' : ''}`);
  for (const l of lines.slice(-25)) log(`    ${l}`);
  if (r.status === 128) {
    log(`${C.dim}    提示：128 通常来自 git —— npx 把 "owner/repo" 当 GitHub 仓库去 clone 了。` +
      `请确认首段是 npm 包名（@scope/pkg 或 pkg@latest），或改用 \`npx skills add owner/repo\`。${C.reset}`);
  }
  return false;
}

/** 浅克隆并检出指定 ref；失败返回 false */
function syncGit(src, workDir, label) {
  ensureBin('git', '未找到 git，请先安装 Git 并加入 PATH。');
  const ref = src.ref || 'HEAD';
  let lastErr = '';
  const tryRun = (args) => {
    try { git(['-C', workDir, ...args]); return true; }
    catch (e) { lastErr = (e.stderr || e.message || '').trim(); return false; }
  };

  if (!exists(path.join(workDir, '.git'))) {
    fs.mkdirSync(path.dirname(workDir), { recursive: true });
    info(`[${label}] 克隆 ${src.repo} ...`);
    const clone = (extra) => {
      fs.rmSync(workDir, { recursive: true, force: true });
      git(['clone', '--depth', '1', ...extra, '--no-checkout', src.repo, workDir]);
    };
    try { clone(['--filter=blob:none']); }
    catch {
      try { clone([]); }
      catch (e) { fail(`[${label}] 克隆失败：${(e.stderr || e.message || '').trim()}`); return false; }
    }
  }

  tryRun(['fetch', '--depth', '1', 'origin', ref]);
  const target = tryRun(['rev-parse', '--verify', '--quiet', `origin/${ref}`]) ? `origin/${ref}` : ref;
  if (!tryRun(['checkout', '-f', target, '--', '.']) && !tryRun(['checkout', '-f', target])) {
    fail(`[${label}] 检出 ${ref} 失败${lastErr ? `：${lastErr}` : ''}`);
    return false;
  }
  return true;
}

/** 展开 entries 成技能任务；dryRun 时只打印落地计划 */
function scan(workDir, entries, destBase, label, dryRun) {
  const tasks = [];
  for (const e of entries) {
    const from = path.join(workDir, e.path);
    if (!exists(from)) {
      if (dryRun) log(`    ${e.path}/  ${C.dim}(来源尚未就绪，拉取后自动发现技能)${C.reset}`);
      else warn(`[${label}] 来源中不存在路径：${e.path}（跳过）`);
      continue;
    }
    const single = exists(path.join(from, 'SKILL.md'));
    const dirs = single ? [from] : findSkills(from);
    if (!dirs.length) { warn(`[${label}] 目录下没有找到技能：${e.path}（跳过）`); continue; }
    if (!single) {
      if (dryRun) log(`    ${e.path}/  (目录，展开 ${dirs.length} 个技能)`);
      else info(`[${label}] ${e.path} 为目录，发现 ${dirs.length} 个技能`);
    }
    for (const dir of dirs) {
      const name = single ? e.as || path.basename(e.path) : path.basename(dir);
      const fromLabel = single ? e.path : relPath(workDir, dir);
      tasks.push({ from: dir, name, fromLabel });
      if (dryRun) log(`    ${fromLabel}  ->  ${path.join(destBase, name)}`);
    }
  }
  return tasks;
}

/** 按 --skills 过滤后，把技能整体替换到本地技能目录 */
function install(tasks, destBase, cfg, label, filter) {
  const picked = filter.length ? tasks.filter((t) => filter.includes(t.name)) : tasks;
  if (filter.length) for (const f of filter) if (!tasks.some((t) => t.name === f)) warn(`[${label}] 未找到技能：${f}`);
  if (!picked.length) return warn(`[${label}] 没有拉取到任何技能`);

  fs.mkdirSync(destBase, { recursive: true });
  for (const t of picked) {
    const dest = path.join(destBase, t.name);
    removeExisting(dest, dest, { force: true, quiet: true });
    fs.cpSync(t.from, dest, {
      recursive: true, dereference: true, force: true,
      filter: (p) => path.basename(p) !== '.git',
    });
    ok(`[${label}] ${t.fromLabel} -> ${path.relative(cfg.__dir, dest)}`);
  }
  ok(`[${label}] 完成，共 ${picked.length} 个技能`);
}

function pullSource(src, cfg, opts) {
  const npx = isNpx(src);
  const label = src.name || src.repo || npxCommand(src);
  const destBase = resolvePath(src.dest || cfg.skillsDir || 'skills', cfg.__dir);
  const workDir = path.join(cfg.__dir, CACHE, label.replace(/[^\w.-]/g, '_'));
  const filter = uniq([...toList(opts.skills ?? opts.skill), ...opts._.slice(1)]);
  const entries = toEntries(src.paths && src.paths.length ? src.paths : npx ? [NPX_PATHS] : []);

  if (!npx && !src.repo) return warn(`[${label}] 缺少 repo（或 npx），跳过`);
  if (!entries.length) return warn(`[${label}] 未配置 paths，跳过`);

  if (opts['dry-run']) {
    info(`[${label}] (dry-run) ${npx ? `将执行：${npxCommand(src)}` : `将从 ${src.repo}@${src.ref || 'HEAD'} 拉取：`}`);
    if (npx) log(`    工作目录：${workDir}`);
    scan(workDir, entries, destBase, label, true);
    if (filter.length) log(`    (仅限: ${filter.join(', ')})`);
    return;
  }

  if (!(npx ? runNpx(src, workDir, label) : syncGit(src, workDir, label))) return;
  install(scan(workDir, entries, destBase, label, false), destBase, cfg, label, filter);
}

// ---------- 软连接 ----------
function isManaged(p, root) {
  if (!isLink(p)) return false;
  const real = realpath(p);
  return !real || path.resolve(real).startsWith(path.resolve(root));
}

function removeExisting(target, root, { force = false, quiet = false } = {}) {
  if (!exists(target) && !isLink(target)) return false;
  if (!force && !isLink(target) && !isManaged(target, root)) {
    if (!quiet) warn(`目标已存在且不是本工具创建的链接，跳过：${target}`);
    return false;
  }
  fs.rmSync(target, { recursive: true, force: true });
  if (!quiet) info(`已移除旧链接：${target}`);
  return true;
}

function makeLink(target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.resolve(target), path.resolve(link), LINK_TYPE);
}

/** 本地技能：skillsDir 下含 SKILL.md 的目录 */
function localSkills(root) {
  if (!exists(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.'))
    .map((d) => d.name)
    .filter((n) => exists(path.join(root, n, 'SKILL.md')))
    .sort();
}

/** 预设名或路径 -> 绝对目录 */
const agentTargets = (names, cfg) => names.flatMap((n) => {
  if (AGENTS[n]) return [resolvePath(AGENTS[n], cfg.__dir)];
  if (/[\\/]/.test(n) || /^[~.]/.test(n)) return [resolvePath(n, cfg.__dir)];
  warn(`未知 Agent 预设：${n}（可用：${Object.keys(AGENTS).join(', ')}）`);
  return [];
});

/**
 * 构建链接任务。优先级：
 *   --agents/--target 决定目标；只给 --skills 时目标仍取 links[]，技能被覆盖；
 *   都不给则按 links[] 原样执行。
 */
function buildJobs(cfg, opts) {
  const root = resolvePath(cfg.skillsDir || 'skills', cfg.__dir);
  const skills = uniq([...toList(opts.skills ?? opts.skill), ...opts._.slice(1)]);
  const wantAgents = toList(opts.agents ?? opts.agent);
  const wantTargets = toList(opts.target ?? opts.targets);
  const jobs = [];
  const push = (skill, targetRoot) => jobs.push({
    skill, targetRoot, src: path.join(root, skill), dest: path.join(targetRoot, skill),
  });

  if (wantAgents.length || wantTargets.length) {
    const targets = uniq([...agentTargets(wantAgents, cfg), ...wantTargets.map((t) => resolvePath(t, cfg.__dir))]);
    if (!targets.length) { fail('未解析到任何目标目录，请用 --agents 或 --target 指定。'); return { root, jobs }; }
    const list = skills.length ? skills : localSkills(root);
    if (!list.length) warn('本地没有可用技能（skillsDir 下未找到含 SKILL.md 的目录）。');
    for (const t of targets) for (const s of list) push(s, t);
    return { root, jobs };
  }

  for (const entry of cfg.links) {
    const targets = uniq([
      ...agentTargets(toList(entry.agents), cfg),
      ...toList(entry.targets).map((t) => resolvePath(t, cfg.__dir)),
    ]);
    if (!targets.length) { warn('links 条目缺少 targets/agents，跳过'); continue; }
    const list = skills.length ? skills : toList(entry.skills);
    for (const t of targets) for (const s of list) push(s, t);
  }
  if (skills.length && !jobs.length) warn('配置里没有可用的 links 目标；请用 --agents 或 --target 指定。');
  return { root, jobs };
}

function doLink(cfg, opts) {
  const { root, jobs } = buildJobs(cfg, opts);
  if (!exists(root)) { fail(`本地技能目录不存在：${root}`); process.exit(1); }
  if (!jobs.length) return warn('没有需要链接的任务。');

  let done = 0, skip = 0, bad = 0;
  for (const { skill, src, dest, targetRoot } of jobs) {
    if (!exists(src)) { warn(`本地技能不存在：${skill}（跳过 -> ${targetRoot}）`); skip++; continue; }
    if (isLink(dest) && path.resolve(realpath(dest)) === path.resolve(src)) { skip++; continue; }

    if (opts['dry-run']) { log(`${C.dim}[dry-run]${C.reset} ${dest} -> ${src}`); done++; continue; }
    try {
      if ((exists(dest) || isLink(dest)) && !removeExisting(dest, root, { force: !!opts.force })) { skip++; continue; }
      makeLink(src, dest);
      ok(`链接：${dest} -> ${src}`);
      done++;
    } catch (e) {
      fail(`创建链接失败：${dest}\n    ${e.message}`);
      if (WIN) log(`${C.dim}    提示：junction 一般无需权限；symlink 需开发者模式或管理员。${C.reset}`);
      bad++;
    }
  }
  log();
  info(`链接完成：新增/更新 ${done}，跳过 ${skip}，失败 ${bad}`);
  if (bad) process.exitCode = 1;
}

function doUnlink(cfg, opts) {
  const { jobs } = buildJobs(cfg, opts);
  let removed = 0, kept = 0;
  for (const { dest } of jobs) {
    if (!isLink(dest)) { if (exists(dest)) kept++; continue; }
    if (opts['dry-run']) { log(`${C.dim}[dry-run]${C.reset} 删除 ${dest}`); removed++; continue; }
    try { fs.rmSync(dest, { recursive: true, force: true }); ok(`已移除：${dest}`); removed++; }
    catch (e) { fail(`移除失败：${dest}\n    ${e.message}`); }
  }
  log();
  info(`清理完成：移除 ${removed}，保留（非链接） ${kept}`);
}

function doStatus(cfg, opts) {
  const root = resolvePath(cfg.skillsDir || 'skills', cfg.__dir);
  log(`${C.bold}配置：${C.reset}${cfg.__file}`);
  log(`${C.bold}本地技能目录：${C.reset}${root}`);
  log();

  const local = localSkills(root);
  log(`${C.bold}本地技能：${C.reset}`);
  log(local.length ? local.map((n) => `  • ${n}`).join('\n') : '  (无)');
  log();

  log(`${C.bold}链接状态：${C.reset}`);
  const { jobs } = buildJobs(cfg, opts);
  if (!jobs.length) return log('  (无任务，可用 --agents/--target 指定目标)');

  const byTarget = new Map();
  for (const j of jobs) byTarget.set(j.targetRoot, [...(byTarget.get(j.targetRoot) || []), j]);
  for (const [target, list] of byTarget) {
    log(`  ${C.cyan}${target}${C.reset}`);
    for (const { skill, dest } of list) {
      if (isLink(dest)) log(`    ${C.green}✔${C.reset} ${skill} -> ${realpath(dest) || '(失效)'}`);
      else if (exists(dest)) log(`    ${C.yellow}●${C.reset} ${skill} （真实目录，未链接）`);
      else log(`    ${C.dim}○${C.reset} ${skill} （未链接）`);
    }
  }
}

function doAgents() {
  log(`${C.bold}内置 Agent 用户级目录预设：${C.reset}`);
  for (const [name, p] of Object.entries(AGENTS)) {
    const dir = resolvePath(p);
    log(`  ${C.cyan}${name.padEnd(10)}${C.reset} ${dir} ${exists(dir) ? `${C.green}(存在)${C.reset}` : `${C.dim}(不存在)${C.reset}`}`);
  }
  log();
  info('用法示例：node sync-skills.mjs link --agents claude,pi --skills grill-me');
  info('也可以直接用 --target 指定自定义目录（可多次）。');
}

// ---------- 帮助 ----------
const COMMANDS = {
  pull: '从配置的仓库 / npx 命令拉取技能到本地技能目录',
  link: '把本地技能软连接到各 Agent 的用户级 skills 目录',
  unlink: '移除本工具创建的软连接（不删真实目录）',
  status: '查看本地技能与各目标的链接状态',
  agents: '列出内置的 Agent 用户级目录预设',
  all: '依次执行 pull + link',
};

const USAGE = `sync-skills.mjs —— 拉取并软连接 Agent Skills

用法：node sync-skills.mjs <命令> [选项] [技能...]

命令：
${Object.entries(COMMANDS).map(([k, v]) => `  ${k.padEnd(8)} ${v}`).join('\n')}
  help     查看帮助：help <命令> 或 <命令> --help

全局选项：
  -c, --config <文件>   指定配置文件，默认 skills.config.json
  --dry-run             只打印将执行的操作，不落盘
  --force               目标已存在且非本工具链接时也强制覆盖
  -h, --help            查看帮助

sources[] 两种来源（skills.config.json）：
  git ："repo" + "ref" + "paths"（目录自动发现其下技能，{ path, as } 可改名）
  npx ："npx": "modern-web-guidance@latest install -y --copy"，自动补 npx -y，
        在 .skills-cache/<name> 执行后从 "paths"（默认 .agents/skills）收技能；
        可选 args[]、env{}、dest

示例：
  node sync-skills.mjs pull --dry-run
  node sync-skills.mjs link --agents pi,claude --skills grill-me
  node sync-skills.mjs status --agents claude
`;

const HELP = {
  pull: `pull —— 拉取技能到本地技能目录
用法：node sync-skills.mjs pull [技能...] [--skills a,b] [--dry-run]
  --skills a,b  只拉取指定技能（目录展开时用于过滤）
  --dry-run     打印将要执行的命令 / 落地计划，不落盘
示例：
  node sync-skills.mjs pull
  node sync-skills.mjs pull --skills grill-me --dry-run`,
  link: `link —— 把本地技能软连接到 Agent 的用户级 skills 目录
用法：node sync-skills.mjs link [技能...] [--agents a,b] [--target DIR]... [--skills a,b] [--force] [--dry-run]
  --agents a,b  内置预设：${Object.keys(AGENTS).join(', ')}
  --target DIR  自定义目标目录，可重复；支持 ~
  --skills a,b  只处理指定技能；目标仍取配置 links[]
  都不写        按配置 links[] 处理；给了 --agents/--target 则处理本地全部技能
  --force       目标已存在且非本工具链接时也覆盖
示例：
  node sync-skills.mjs link --agents pi,claude
  node sync-skills.mjs link --skills grill-me --dry-run`,
  unlink: `unlink —— 移除本工具创建的软连接（不删真实目录）
用法：node sync-skills.mjs unlink [技能...] [--agents a,b] [--target DIR]... [--skills a,b] [--dry-run]`,
  status: `status —— 查看本地技能与各目标的链接状态
用法：node sync-skills.mjs status [--agents a,b] [--target DIR]... [--skills a,b]`,
  agents: `agents —— 列出内置的 Agent 用户级目录预设
用法：node sync-skills.mjs agents`,
  all: `all —— 依次执行 pull 和 link
用法：node sync-skills.mjs all [--agents a,b] [--target DIR]... [--force] [--dry-run]`,
};

function printHelp(topic) {
  if (HELP[topic]) return log(HELP[topic]);
  if (topic && topic !== 'help') {
    fail(`没有 \`${topic}\` 的帮助。`);
    log(`可用命令：${Object.keys(COMMANDS).join(' | ')}`);
    log();
  }
  log(USAGE.trimEnd());
}

// ---------- 入口 ----------
function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  const helpArg = opts.help ?? opts.h;

  if (cmd === 'help' || helpArg) {
    const topic = cmd === 'help' ? opts._[1] : typeof helpArg === 'string' ? helpArg : cmd;
    printHelp(topic);
    return;
  }

  const cfgPath = [opts.config, opts.c].find((v) => typeof v === 'string');
  const cfg = loadConfig(cfgPath);
  const pull = () => cfg.sources.forEach((s) => pullSource(s, cfg, opts));
  const actions = {
    pull,
    link: () => doLink(cfg, opts),
    unlink: () => doUnlink(cfg, opts),
    status: () => doStatus(cfg, opts),
    agents: () => doAgents(),
    all: () => { pull(); doLink(cfg, opts); },
  };

  const action = actions[cmd || 'all'];
  if (!action) {
    fail(`未知命令：${cmd}`);
    log();
    printHelp();
    process.exit(1);
  }
  action();
}

main();
