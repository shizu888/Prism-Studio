import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const localAppData = process.env.LOCALAPPDATA;
if (!localAppData) {
  console.error('[pack:app] 未检测到 LOCALAPPDATA 环境变量，无法部署到用户应用目录。');
  process.exit(1);
}

const installDir = path.join(localAppData, 'Programs', 'Prism Studio');
const buildTmpDir = path.join(projectRoot, '.build_tmp');
const unpackedDir = path.join(buildTmpDir, 'win-unpacked');
const exeName = 'Prism Studio.exe';

function isAppRunning() {
  const res = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${exeName}`, '/NH'], {
    encoding: 'utf8'
  });
  return (res.stdout || '').toLowerCase().includes(exeName.toLowerCase());
}

function runShell(commandLine) {
  const res = spawnSync(commandLine, {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: true
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function createDesktopShortcut(targetExe, workingDir, shortcutName = 'Prism Studio.lnk', args = '') {
  const psScript = `
$ErrorActionPreference = 'Stop'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop $env:PRISM_SHORTCUT_NAME
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath = $env:PRISM_TARGET_EXE
if ($env:PRISM_TARGET_ARGS) { $sc.Arguments = $env:PRISM_TARGET_ARGS }
$sc.WorkingDirectory = $env:PRISM_WORK_DIR
$sc.IconLocation = "$($env:PRISM_TARGET_EXE),0"
$sc.Description = $env:PRISM_SHORTCUT_DESC
$sc.Save()
Write-Output $lnkPath
`;
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PRISM_TARGET_EXE: targetExe,
        PRISM_TARGET_ARGS: args,
        PRISM_WORK_DIR: workingDir,
        PRISM_SHORTCUT_NAME: shortcutName,
        PRISM_SHORTCUT_DESC: args ? 'Prism Studio（无 PPT 电影级演示模式）' : 'Prism Studio'
      }
    }
  );
  return out.trim();
}

function main() {
  const t0 = Date.now();

  if (isAppRunning()) {
    console.error('[pack:app] 检测到 Prism Studio 正在运行，请先关闭窗口后再重新打包。');
    process.exit(1);
  }

  console.log('[pack:app] 1/4 编译主进程、预加载脚本与渲染进程...');
  runShell('npm run build');

  console.log('[pack:app] 2/4 清理旧的临时打包目录并运行 electron-builder...');
  fs.rmSync(buildTmpDir, { recursive: true, force: true });
  runShell('npx electron-builder --win dir --config electron-builder.yml');

  const builtExe = path.join(unpackedDir, exeName);
  if (!fs.existsSync(builtExe)) {
    console.error(`[pack:app] 打包异常：未找到输出文件 ${builtExe}`);
    process.exit(1);
  }

  // 校验关键运行资源完整落位
  const requiredAssets = [
    'resources/app/out/main/index.js',
    'resources/app/out/preload/index.js',
    'resources/app/out/renderer/index.html',
    'resources/app/out/renderer/media/01_opening.mp4',
    'resources/app/out/renderer/audio/01_opening.wav',
    'resources/app/out/renderer/audio/demo/demo_ack_start.wav',
    'resources/app/out/renderer/demo/stage_05_upscaled.jpg',
    'resources/app/out/renderer/vendor/opencv/opencv.js',
    'resources/app/resources/prism_studio.ico',
    'resources/app/sidecar/server.py',
    'resources/app/sidecar/models.json',
    'resources/app/skills/portrait_retouch.md',
    'resources/app/skills/landscape_grading.md'
  ];
  for (const rel of requiredAssets) {
    const abs = path.join(unpackedDir, rel);
    if (!fs.existsSync(abs)) {
      console.error(`[pack:app] 缺少关键打包资源：${rel}`);
      process.exit(1);
    }
  }

  console.log(`[pack:app] 3/4 部署正式软件至 ${installDir} ...`);
  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  fs.rmSync(installDir, { recursive: true, force: true });
  fs.cpSync(unpackedDir, installDir, { recursive: true });

  // 清理工程目录下的临时打包产物，保持工作区整洁
  fs.rmSync(buildTmpDir, { recursive: true, force: true });

  console.log('[pack:app] 4/4 生成桌面快捷方式（正常版 + 演示模式）...');
  const installedExe = path.join(installDir, exeName);
  const shortcutPath = createDesktopShortcut(installedExe, installDir, 'Prism Studio.lnk', '');
  const demoShortcutPath = createDesktopShortcut(
    installedExe,
    installDir,
    'Prism Studio 演示模式.lnk',
    '--demo'
  );

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[pack:app] 打包部署完成（耗时 ${sec}s）`);
  console.log(`  正式程序: ${installedExe}`);
  console.log(`  桌面入口: ${shortcutPath}`);
  console.log(`  演示入口: ${demoShortcutPath}`);
}

main();
