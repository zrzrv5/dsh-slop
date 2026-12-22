import type { Quality, Representation, TrajectoryFormat, TrajectoryNotice } from '@dsh-slop/workbench-contract'
import { formatCount } from './format.ts'
import type { ViewerErrorCode } from './state.ts'

export type ViewerLocale = 'en' | 'zh-CN'
export interface ErrorText { readonly title: string; readonly next: string }

export interface Messages {
  readonly atoms: (count: number) => string
  readonly frameOf: (frame: string, total: string) => string
  readonly step: (step: number) => string
  readonly loading: string
  readonly loadingBytes: (read: string, total: string) => string
  readonly empty: ErrorText
  readonly errors: Readonly<Record<ViewerErrorCode, ErrorText>>
  readonly retry: string
  readonly signIn: string
  readonly notice: (notice: TrajectoryNotice) => string
  readonly notices: (count: number) => string
  readonly machine: string
  readonly stepLabel: string
  readonly linkLost: string
  readonly readingStopped: string
  readonly indexFailed: (source: string, message: string) => string
  readonly frameFailed: (frame: string) => string
  readonly contextLost: string
  readonly noWebgl: string
  readonly viewport: string
  readonly keys: string
  readonly play: string
  readonly pause: string
  readonly previous: string
  readonly next: string
  readonly loop: string
  readonly speed: string
  readonly fps: (fps: number) => string
  readonly slow: (rate: number, fps: number) => string
  readonly timeline: string
  readonly playback: string
  readonly frameNumber: string
  readonly sourceStart: (source: string) => string
  readonly controls: string
  readonly close: string
  readonly fit: string
  readonly copyImage: string
  readonly copied: string
  readonly saved: string
  readonly copyFailed: string
  readonly species: string
  readonly showAll: string
  readonly showSpecies: (label: string) => string
  readonly colorOf: (label: string) => string
  readonly display: string
  readonly representation: string
  readonly representations: Readonly<Record<Representation, string>>
  readonly quality: string
  readonly qualities: Readonly<Record<Quality, string>>
  readonly size: string
  readonly cell: string
  readonly wrap: string
  readonly slice: string
  readonly sliceOn: string
  readonly axis: string
  readonly from: string
  readonly to: string
  readonly view: string
  readonly viewAlong: (axis: string) => string
  readonly lookAlong: string
  readonly selectAtom: string
  readonly noAtom: string
  readonly selection: string
  readonly clearSelection: string
  readonly distance: string
  readonly acrossBoundary: string
  readonly data: string
  readonly format: string
  readonly formats: Readonly<Record<TrajectoryFormat, string>>
  readonly files: string
  readonly atomCount: string
  readonly lengths: string
  readonly angles: string
  readonly periodic: string
  readonly none: string
  readonly start3d: string
  readonly stop3d: string
  readonly openInSidebar: string
}

const formats = {
  'lammps-dump': 'LAMMPS dump', 'lammps-data': 'LAMMPS data', 'vasp-poscar': 'VASP POSCAR', 'vasp-xdatcar': 'VASP XDATCAR',
  'vasp-outcar': 'VASP OUTCAR', 'deepmd-npy': 'DeePMD npy', 'deepmd-raw': 'DeePMD raw',
} as const

const en: Messages = {
  atoms: count => `${formatCount(count)} ${count === 1 ? 'atom' : 'atoms'}`,
  frameOf: (frame, total) => `Frame ${frame} of ${total}`,
  step: step => `step ${formatCount(step)}`,
  loading: 'Opening…',
  loadingBytes: (read, total) => `Reading ${read} of ${total}`,
  empty: { title: 'No trajectory open', next: 'Open a LAMMPS, VASP or DeePMD file from Files.' },
  errors: {
    'not-connected': { title: 'Not connected to this Machine', next: 'Sign in, then the file opens here.' },
    busy: { title: 'The Machine is busy', next: 'It accepts no further session right now. Close a terminal or wait, then try again.' },
    'not-found': { title: 'File not found', next: 'It may have been moved or renamed. Check the path in Files.' },
    'permission-denied': { title: 'No permission to read this file', next: 'Change its permissions on the Machine, or ask its owner.' },
    'not-a-file': { title: 'This is not a file', next: 'Choose a trajectory file.' },
    'not-a-directory': { title: 'This is not a folder', next: 'Choose the folder that holds the data set.' },
    'already-exists': { title: 'The file already exists', next: 'Choose another name.' },
    'not-empty': { title: 'The folder is not empty', next: 'Choose another folder.' },
    'stale-version': { title: 'The file changed while it was being read', next: 'Open it again to read the new version.' },
    'too-large': { title: 'This file is too large to open', next: 'Open a shorter part of the run.' },
    'no-space': { title: 'No space left on the Machine', next: 'Free some space, then try again.' },
    unsupported: { title: 'Format not supported', next: 'LAMMPS dump and data, VASP POSCAR, XDATCAR and OUTCAR, and DeePMD sets can be opened.' },
    aborted: { title: 'Opening was stopped', next: 'Try again to open it.' },
    transport: { title: 'The connection dropped', next: 'Try again. Nothing on the Machine was changed.' },
    unreadable: { title: 'This file could not be read', next: 'It may be incomplete or damaged. Check how it ends in Files.' },
    'no-frames': { title: 'No complete frame yet', next: 'Try again once the simulation has written one.' },
  },
  retry: 'Try again',
  signIn: 'Sign in',
  notice: ({ code, source, step }) => {
    const at = step === undefined ? '' : ` ${formatCount(step)}`
    switch (code) {
      case 'truncated': return `${source} ends inside a frame${at === '' ? '' : ` after step${at}`}, for example because the run is still writing. All complete frames are shown.`
      case 'joined': return `${source} continues the run${at === '' ? '' : ` from step${at}`}.`
      case 'overlap-skipped': return `Repeated frames in ${source} are left out.`
      case 'assumed-elements': return `${source} does not name its elements, so they are assumed.`
      case 'assumed-units': return `${source} does not state its length unit. Å is assumed.`
    }
  },
  notices: count => `${count} ${count === 1 ? 'note' : 'notes'}`,
  machine: 'Machine', stepLabel: 'Step',
  linkLost: 'Connection lost. Loaded frames still work.',
  readingStopped: 'Reading stopped early. Loaded frames still work.',
  indexFailed: (source, message) => `Reading ${source} stopped: ${message.replace(/[.。]?$/, '.')}`,
  frameFailed: frame => `Frame ${frame} could not be read.`,
  contextLost: 'Graphics were interrupted. Restoring…',
  noWebgl: 'This browser cannot show 3D here, so this is a still picture. Turn on hardware acceleration, or try another browser.',
  viewport: '3D view',
  keys: 'Space plays. Left and right arrows change the frame. Shift with arrows rotates, plus and minus zoom. X, Y, Z and 0 set the view, F fits it.',
  play: 'Play', pause: 'Pause', previous: 'Previous frame', next: 'Next frame', loop: 'Loop', speed: 'Speed',
  fps: fps => `${fps} fps`,
  slow: (rate, fps) => `Frames arrive slowly: ${rate} of ${fps} fps shown, the rest are skipped.`,
  timeline: 'Timeline', playback: 'Playback', frameNumber: 'Frame',
  sourceStart: source => `${source} starts here`,
  controls: 'Controls', close: 'Close', fit: 'Fit to view',
  copyImage: 'Copy image', copied: 'Image copied', saved: 'Image saved', copyFailed: 'The image could not be copied',
  species: 'Species', showAll: 'Show all',
  showSpecies: label => `Show ${label}`, colorOf: label => `Colour of ${label}`,
  display: 'Display', representation: 'Style', representations: { spheres: 'Spheres', 'ball-and-stick': 'Ball and stick', points: 'Points' },
  quality: 'Quality', qualities: { auto: 'Automatic', high: 'Best', fast: 'Fast' },
  size: 'Size', cell: 'Cell', wrap: 'Wrap atoms',
  slice: 'Slice', sliceOn: 'Show a slice', axis: 'Along', from: 'From', to: 'To',
  view: 'View', viewAlong: axis => `View along ${axis}`,
  lookAlong: 'Look along', selectAtom: 'Select atom id', noAtom: 'No atom has this id',
  selection: 'Selected atoms', clearSelection: 'Clear selection', distance: 'Distance', acrossBoundary: 'nearest image',
  data: 'Data', format: 'Format', formats, files: 'Files', atomCount: 'Atoms', lengths: 'a, b, c', angles: 'α, β, γ', periodic: 'Periodic', none: 'none',
  start3d: 'View in 3D', stop3d: 'Stop 3D', openInSidebar: 'Open in sidebar',
}

const zh: Messages = {
  atoms: count => `${formatCount(count)} 个原子`,
  frameOf: (frame, total) => `第 ${frame} 帧，共 ${total} 帧`,
  step: step => `步数 ${formatCount(step)}`,
  loading: '正在打开…',
  loadingBytes: (read, total) => `已读取 ${read}，共 ${total}`,
  empty: { title: '尚未打开轨迹', next: '在“文件”中打开 LAMMPS、VASP 或 DeePMD 文件。' },
  errors: {
    'not-connected': { title: '尚未连接到这台机器', next: '登录后，文件会在这里打开。' },
    busy: { title: '机器正忙', next: '它现在无法接受新的会话。请关闭一个终端或稍候，再重试。' },
    'not-found': { title: '找不到文件', next: '它可能已被移动或改名，请在“文件”中检查路径。' },
    'permission-denied': { title: '没有读取权限', next: '请在机器上修改权限，或联系文件所有者。' },
    'not-a-file': { title: '这不是文件', next: '请选择一个轨迹文件。' },
    'not-a-directory': { title: '这不是文件夹', next: '请选择数据集所在的文件夹。' },
    'already-exists': { title: '文件已存在', next: '请换一个名称。' },
    'not-empty': { title: '文件夹不为空', next: '请选择其他文件夹。' },
    'stale-version': { title: '读取时文件发生了变化', next: '请重新打开以读取新版本。' },
    'too-large': { title: '文件太大，无法打开', next: '请打开较短的一段。' },
    'no-space': { title: '机器上没有剩余空间', next: '清理空间后再试。' },
    unsupported: { title: '不支持这种格式', next: '可打开 LAMMPS dump 和 data，VASP POSCAR、XDATCAR 和 OUTCAR，以及 DeePMD 数据集。' },
    aborted: { title: '已停止打开', next: '可以重试。' },
    transport: { title: '连接中断', next: '请重试。机器上的内容没有改动。' },
    unreadable: { title: '无法读取这个文件', next: '它可能不完整或已损坏，请在“文件”中查看结尾。' },
    'no-frames': { title: '还没有完整的帧', next: '等模拟写出一帧后再试。' },
  },
  retry: '重试',
  signIn: '登录',
  notice: ({ code, source, step }) => {
    const at = step === undefined ? undefined : formatCount(step)
    switch (code) {
      case 'truncated': return `${source} 在一帧中间结束${at === undefined ? '' : `（第 ${at} 步之后）`}，可能是模拟仍在写入。已显示所有完整的帧。`
      case 'joined': return `${source} ${at === undefined ? '' : `从第 ${at} 步`}接续前面的运行。`
      case 'overlap-skipped': return `已略去 ${source} 中重复的帧。`
      case 'assumed-elements': return `${source} 没有写明元素，此处为推定。`
      case 'assumed-units': return `${source} 没有写明长度单位，按 Å 处理。`
    }
  },
  notices: count => `${count} 条说明`,
  machine: '机器', stepLabel: '步数',
  linkLost: '连接已断开，已加载的帧仍可查看。',
  readingStopped: '读取提前中止，已加载的帧仍可查看。',
  indexFailed: (source, message) => `读取 ${source} 时中止：${message.replace(/[.。]?$/, '。')}`,
  frameFailed: frame => `无法读取第 ${frame} 帧。`,
  contextLost: '图形显示中断，正在恢复…',
  noWebgl: '此浏览器无法在这里显示 3D，因此显示静态图。请开启硬件加速，或换用其他浏览器。',
  viewport: '3D 视图',
  keys: '空格键播放，左右方向键切换帧，按住 Shift 加方向键旋转，加减号缩放，X、Y、Z 和 0 切换视角，F 适应窗口。',
  play: '播放', pause: '暂停', previous: '上一帧', next: '下一帧', loop: '循环', speed: '速度',
  fps: fps => `${fps} fps`,
  slow: (rate, fps) => `帧到达较慢：显示 ${rate} / ${fps} fps，其余跳过。`,
  timeline: '时间轴', playback: '播放', frameNumber: '帧',
  sourceStart: source => `${source} 从这里开始`,
  controls: '控制', close: '关闭', fit: '适应窗口',
  copyImage: '复制图片', copied: '图片已复制', saved: '图片已保存', copyFailed: '无法复制图片',
  species: '元素', showAll: '全部显示',
  showSpecies: label => `显示 ${label}`, colorOf: label => `${label} 的颜色`,
  display: '显示', representation: '样式', representations: { spheres: '球', 'ball-and-stick': '球棍', points: '点' },
  quality: '画质', qualities: { auto: '自动', high: '最佳', fast: '快速' },
  size: '大小', cell: '晶胞', wrap: '原子折回晶胞',
  slice: '切片', sliceOn: '只显示切片', axis: '方向', from: '从', to: '到',
  view: '视角', viewAlong: axis => `沿 ${axis} 方向观察`,
  lookAlong: '视线方向', selectAtom: '选择原子编号', noAtom: '没有这个编号的原子',
  selection: '所选原子', clearSelection: '取消选择', distance: '距离', acrossBoundary: '最近镜像',
  data: '数据', format: '格式', formats, files: '文件', atomCount: '原子数', lengths: 'a, b, c', angles: 'α, β, γ', periodic: '周期方向', none: '无',
  start3d: '查看 3D', stop3d: '停止 3D', openInSidebar: '在侧边栏打开',
}

export const messages = (locale: ViewerLocale = 'en'): Messages => locale === 'zh-CN' ? zh : en
