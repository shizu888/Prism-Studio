import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const localAppData = process.env.LOCALAPPDATA;
if (!localAppData) {
  console.error('[sync:app] 未检测到 LOCALAPPDATA 环境变量。');
  process.exit(1);
}

const installDir = path.join(localAppData, 'Programs', 'Prism Studio');
const exeName = 'Prism Studio.exe';
const installedExe = path.join(installDir, exeName);
const targetAppDir = path.join(installDir, 'resources', 'app');

function isAppRunning() {
  const res = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${exeName}`, '/NH'], {
    encoding: 'utf8'
  });
  return (res.stdout || '').toLowerCase().includes(exeName.toLowerCase());
}

function main() {
  const t0 = Date.now();

  if (!fs.existsSync(installedExe)) {
    console.error('[sync:app] 尚未检测到已部署的正式软件，请先执行 npm run pack:app 完成首次打包。');
    process.exit(1);
  }

  if (isAppRunning()) {
    console.error('[sync:app] 检测到 Prism Studio 正在运行，请先关闭窗口后再同步更新。');
    process.exit(1);
  }

  console.log('[sync:app] 1/2 编译最新代码...');
  const buildRes = spawnSync('npm run build', {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: true
  });
  if (buildRes.status !== 0) {
    process.exit(buildRes.status ?? 1);
  }

  console.log('[sync:app] 2/2 增量同步最新构建产物至桌面正式版...');
  const srcOut = path.join(projectRoot, 'out');
  const dstOut = path.join(targetAppDir, 'out');
  fs.mkdirSync(dstOut, { recursive: true });

  // robocopy 返回码 0~7 均为成功（仅拷贝发生变更的文件，未改动的视频/音频/OpenCV 零耗时跳过）
  const robo = spawnSync(
    'robocopy',
    [srcOut, dstOut, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XF', '*.txt'],
    { stdio: 'inherit' }
  );
  if ((robo.status ?? 16) >= 8) {
    console.error(`[sync:app] 同步失败，robocopy 退出码：${robo.status}`);
    process.exit(robo.status ?? 1);
  }

  // 同步本地 AI sidecar（若存在），排除 Python 缓存
  const srcSidecar = path.join(projectRoot, 'sidecar');
  if (fs.existsSync(srcSidecar)) {
    const dstSidecar = path.join(targetAppDir, 'sidecar');
    fs.mkdirSync(dstSidecar, { recursive: true });
    const roboSidecar = spawnSync(
      'robocopy',
      [
        srcSidecar,
        dstSidecar,
        '/MIR',
        '/NFL',
        '/NDL',
        '/NJH',
        '/NJS',
        '/NP',
        '/XD',
        '__pycache__',
        '/XF',
        '*.pyc'
      ],
      { stdio: 'inherit' }
    );
    if ((roboSidecar.status ?? 16) >= 8) {
      console.error(`[sync:app] sidecar 同步失败，robocopy 退出码：${roboSidecar.status}`);
      process.exit(roboSidecar.status ?? 1);
    }
  }

  // 同步专业修图 Skill 包（供内置 MCP Server 读取）
  const srcSkills = path.join(projectRoot, 'skills');
  if (fs.existsSync(srcSkills)) {
    const dstSkills = path.join(targetAppDir, 'skills');
    fs.mkdirSync(dstSkills, { recursive: true });
    const roboSkills = spawnSync(
      'robocopy',
      [srcSkills, dstSkills, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
      { stdio: 'inherit' }
    );
    if ((roboSkills.status ?? 16) >= 8) {
      console.error(`[sync:app] skills 同步失败，robocopy 退出码：${roboSkills.status}`);
      process.exit(roboSkills.status ?? 1);
    }
  }

  // 同步图标与精简元信息
  const srcIco = path.join(projectRoot, 'resources', 'prism_studio.ico');
  const dstIco = path.join(targetAppDir, 'resources', 'prism_studio.ico');
  fs.mkdirSync(path.dirname(dstIco), { recursive: true });
  fs.copyFileSync(srcIco, dstIco);

  const srcPkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  const runtimePkg = {
    name: srcPkg.name,
    version: srcPkg.version,
    description: srcPkg.description,
    main: srcPkg.main
  };
  fs.writeFileSync(path.join(targetAppDir, 'package.json'), JSON.stringify(runtimePkg, null, 2));

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[sync:app] 增量更新完成（耗时 ${sec}s），直接双击桌面 Prism Studio 即可体验最新版。`);
}

main();
