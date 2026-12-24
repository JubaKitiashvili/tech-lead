// tests/lib/gemini-media.test.mjs
// Unit tests for scripts/gemini-media.mjs — zero network calls, zero live agy runs.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import * as media from '../../scripts/gemini-media.mjs'
import { ROOT } from '../helpers.mjs'

const {
  DEEP_MODEL,
  DEFAULT_MODEL,
  buildPrompt,
  detectMode,
  formatTimestampSec,
  isYouTubeUrl,
  parseAnalyzeArgs,
  parseClip,
  parseTimestampSec,
  requiredTools,
  resolveModel,
  runMedia,
  shiftReportTimestamps,
  shiftTimestampString,
} = media

const SCRIPT = path.join(ROOT, 'scripts', 'gemini-media.mjs')
const reportFor = mode => ({ mode, summary: 'ok', timeline: [], artifacts_shown: [], verbal_only_claims: [], cannot_see_or_verify: [] })
const agySuccess = (mode, more = {}) => ({ status: 0, stdout: JSON.stringify({ status: 'SUCCESS', structured_output: reportFor(mode), ...more }), stderr: '' })
// What ffprobe prints for a recording with these streams.
const probed = (...types) => ({ status: 0, stdout: JSON.stringify({ streams: types.map(t => ({ codec_type: t, disposition: { attached_pic: 0 } })) }), stderr: '' })
const converted = { status: 0, stdout: 'frame=3\nout_time_us=3000000\nprogress=end\n', stderr: '' }
// A runner that answers per tool and records the calls: fakeRun({ agy: (args, opts) => ..., ... }).
const fakeRun = answers => {
  const calls = []
  const run = (bin, args, opts) => {
    const name = path.basename(bin)
    calls.push({ name, args, opts })
    if (!answers[name]) throw new Error(`unexpected tool: ${name}`)
    return typeof answers[name] === 'function' ? answers[name](args, opts) : answers[name]
  }
  return { run, calls, names: () => calls.map(c => c.name) }
}
const argAfter = (args, flag) => args[args.indexOf(flag) + 1]

// A temp folder for one test, removed afterwards. The real path, as the script reports it.
async function withTmp(fn) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-')))
  try { return await fn(tmp) } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}

function makeFakeTools(dir, names = ['agy', 'yt-dlp', 'ffmpeg', 'ffprobe']) {
  const env = {}
  const map = { agy: 'TECH_LEAD_AGY_BIN', 'yt-dlp': 'TECH_LEAD_YTDLP_BIN', ffmpeg: 'TECH_LEAD_FFMPEG_BIN', ffprobe: 'TECH_LEAD_FFPROBE_BIN' }
  for (const name of names) {
    const p = path.join(dir, name)
    fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    env[map[name]] = p
  }
  return env
}

describe('gemini-media pure helpers', () => {
  it('validates YouTube URLs strictly', () => {
    assert.equal(isYouTubeUrl('https://www.youtube.com/watch?v=hwP7WQkmECE'), true)
    assert.equal(isYouTubeUrl('https://youtu.be/hwP7WQkmECE'), true)
    assert.equal(isYouTubeUrl('https://m.youtube.com/shorts/abc'), true)
    assert.equal(isYouTubeUrl('ftp://youtube.com/watch?v=abc'), false)
    assert.equal(isYouTubeUrl('https://evil-youtube.com/watch?v=abc'), false)
    assert.equal(isYouTubeUrl('/tmp/video.mp4'), false)
  })

  it('parses and formats timestamps and clips', () => {
    assert.equal(parseTimestampSec('02:05'), 125)
    assert.equal(parseTimestampSec('1:02:05'), 3725)
    assert.equal(parseTimestampSec('02:60'), null)
    assert.equal(formatTimestampSec(125), '02:05')
    assert.equal(formatTimestampSec(3725), '01:02:05')

    const clip = parseClip('02:00-05:30')
    assert.deepEqual(clip, {
      raw: '02:00-05:30',
      startSec: 120,
      endSec: 330,
      durationSec: 210,
      startStr: '02:00',
      endStr: '05:30',
    })
    assert.equal(parseClip('05:00-02:00'), null)
    assert.equal(parseClip('05:00-05:00'), null)
    assert.equal(parseClip('bad'), null)
  })

  it('shifts clip-relative timestamps deterministically across report fields', () => {
    assert.equal(shiftTimestampString('00:40-01:12', 120), '02:40-03:12')
    assert.equal(shiftTimestampString('p.3', 120), 'p.3')
    const shifted = shiftReportTimestamps({
      mode: 'youtube',
      summary: 'ok',
      timeline: [{ location: '00:15-00:30', kind: 'demo', on_screen: 'a', spoken: 'b' }],
      artifacts_shown: [{ location: '01:00', type: 'code', content: 'x' }],
      verbal_only_claims: [{ location: '02:05', claim: 'y' }],
      cannot_see_or_verify: [],
    }, 120)
    assert.equal(shifted.timeline[0].location, '02:15-02:30')
    assert.equal(shifted.artifacts_shown[0].location, '03:00')
    assert.equal(shifted.verbal_only_claims[0].location, '04:05')
  })

  it('shifts only marked media times in free text, not clock times that are content', () => {
    const report = {
      mode: 'video',
      summary: 'Crash at [t=00:40].',
      timeline: [{ location: '00:40', kind: 'bug', on_screen: 'status bar 09:41, toast at [t=00:42]', spoken: 'see [t=00:10-00:20]' }],
      artifacts_shown: [{ location: '00:40', type: 'ui', content: 'alarm 07:30' }],
      verbal_only_claims: [],
      cannot_see_or_verify: ['Blurry at [t=00:40]'],
    }
    const shifted = shiftReportTimestamps(report, 120)
    assert.equal(shifted.summary, 'Crash at 02:40.')
    assert.equal(shifted.timeline[0].on_screen, 'status bar 09:41, toast at 02:42')
    assert.equal(shifted.timeline[0].spoken, 'see 02:10-02:20')
    assert.equal(shifted.artifacts_shown[0].content, 'alarm 07:30')
    assert.deepEqual(shifted.cannot_see_or_verify, ['Blurry at 02:40'])
    assert.equal(media.resolveMarkedTimes('[t=00:10, 00:20] [t=00:05–00:07] [t=note]', 120), '02:10, 02:20 02:05–02:07 [t=note]')
    const marked = shiftReportTimestamps({ ...report, timeline: [{ ...report.timeline[0], location: '[t=00:03]' }] }, 120)
    assert.equal(marked.timeline[0].location, '02:03', 'a marked location is shifted once')
    assert.equal(shiftReportTimestamps(report, 0).summary, 'Crash at 00:40.', 'the mark goes away without a clip too')
  })

  it('detects modes cleanly and refuses mixed URL + local inputs', () => {
    assert.equal(detectMode(['https://youtu.be/abc']), 'youtube')
    assert.equal(detectMode(['/a/before.png', '/a/after.png']), 'visual-diff')
    assert.equal(detectMode(['/a/bug.mp4']), 'video')
    assert.equal(detectMode(['/a/bug.mp4'], true), 'audio')
    assert.equal(detectMode(['/a/call.m4a']), 'audio')
    assert.equal(detectMode(['/a/spec.pdf']), 'doc')
    assert.equal(detectMode(['https://youtu.be/abc', '/a/x.png']), null)
  })

  it('resolves model priority: flag > env > --deep > default', () => {
    assert.equal(resolveModel({ deep: false }, {}), DEFAULT_MODEL)
    assert.equal(resolveModel({ deep: true }, {}), DEEP_MODEL)
    assert.equal(resolveModel({ deep: false }, { TECH_LEAD_GEMINI_MODEL: 'custom-m' }), 'custom-m')
    assert.equal(resolveModel({ model: 'flag-m', deep: true }, { TECH_LEAD_GEMINI_MODEL: 'custom-m' }), 'flag-m')
  })

  it('validates CLI flags and rejects bad arguments', () => {
    const ok = parseAnalyzeArgs(['https://youtu.be/abc', '--clip', '01:00-02:00', '--deep', '--fps', '2'])
    assert.equal(ok.opts.mode, 'youtube')
    assert.equal(ok.opts.deep, true)
    assert.equal(ok.opts.fps, 2)
    assert.equal(ok.opts.clip.durationSec, 60)

    assert.throws(() => parseAnalyzeArgs([]), /at least one input/)
    assert.throws(() => parseAnalyzeArgs(['https://youtu.be/abc', '--unknown']), /unknown option/)
    assert.throws(() => parseAnalyzeArgs(['https://youtu.be/abc', '--fps', '0']), /--fps/)
    assert.throws(() => parseAnalyzeArgs(['https://youtu.be/abc', '--mode', 'video']), /require mode youtube/)
    assert.throws(() => parseAnalyzeArgs(['/a/x.mp4', '--height', '481']), /--height must be an even integer/)
  })

  it('turns video with --audio-only into mode audio, and refuses the flag for images and documents', () => {
    for (const argv of [['/a/x.mp4', '--mode', 'video', '--audio-only'], ['/a/x.mp4', '--mode', 'audio'], ['/a/x.mp4', '--audio-only']]) {
      const { inputs, opts } = parseAnalyzeArgs(argv)
      assert.equal(opts.mode, 'audio', argv.join(' '))
      assert.equal(opts.audioOnly, true, argv.join(' '))
      assert.ok(requiredTools({ mode: opts.mode, inputs, opts, fileSizes: [10] }).includes('ffmpeg'), argv.join(' '))
    }
    assert.throws(() => parseAnalyzeArgs(['/a/x.png', '--audio-only']), /--audio-only does not apply to mode visual-diff/)
    assert.throws(() => parseAnalyzeArgs(['/a/x.pdf', '--audio-only']), /--audio-only does not apply to mode doc/)
  })

  it('refuses inputs that would be dropped', () => {
    assert.throws(() => parseAnalyzeArgs(['/a/a.mp4', '/a/b.mp4', '--mode', 'video']), /exactly one input/)
    assert.throws(() => parseAnalyzeArgs(['/a/a.mp3', '/a/b.mp3', '--mode', 'audio']), /exactly one input/)
    assert.throws(() => parseAnalyzeArgs(['/a/a.png', '/a/b.png', '--clip', '00:01-00:02']), /--clip does not apply to mode visual-diff/)
    assert.throws(() => parseAnalyzeArgs(['/a/a.pdf', '--clip', '00:01-00:02']), /--clip does not apply to mode doc/)
    assert.equal(parseAnalyzeArgs(['/a/a.pdf', '/a/b.pdf']).opts.mode, 'doc')
  })

  it('frames media as untrusted data in the prompt', () => {
    const p = buildPrompt({ mode: 'youtube', files: ['/tmp/p.mp4'], question: 'Find JSON', audioOnly: false, clip: parseClip('02:00-05:00'), fps: 1 })
    assert.match(p, /UNTRUSTED DATA/)
    assert.match(p, /Find JSON/)
    assert.match(p, /trimmed clip of 180s/)
    assert.match(p, /sampled at 1 fps/)
    const asIs = buildPrompt({ mode: 'video', files: ['/tmp/p.mp4'], question: null, audioOnly: false, clip: null, fps: null })
    assert.doesNotMatch(asIs, /sampled/, 'a file sent as it is was not resampled')
  })

  it('computes required tools accurately', () => {
    assert.deepEqual(requiredTools({ mode: 'youtube', inputs: ['https://youtu.be/a'], opts: { audioOnly: false, clip: null, fps: null } }), ['agy', 'yt-dlp', 'ffmpeg', 'ffprobe'])
    assert.deepEqual(requiredTools({ mode: 'visual-diff', inputs: ['/a.png', '/b.png'], opts: { audioOnly: false, clip: null, fps: null } }), ['agy'])
    assert.deepEqual(requiredTools({ mode: 'video', inputs: ['/a.mp4'], opts: { audioOnly: false, clip: null, fps: null }, fileSizes: [100_000] }), ['agy'])
    assert.deepEqual(requiredTools({ mode: 'video', inputs: ['/a.mp4'], opts: { audioOnly: false, clip: null, fps: null }, fileSizes: [10_000_000] }), ['agy', 'ffmpeg', 'ffprobe'])
  })
})

describe('gemini-media runMedia execution', () => {
  it('returns exit 3 unavailable when agy is missing on check', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    try {
      const res = await runMedia(['check'], { env: { PATH: tmp }, home: tmp })
      assert.equal(res.code, 3)
      assert.equal(res.out.state, 'unavailable')
      assert.equal(res.out.tools.agy, null)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports --dry-run on local screenshots without spawning agy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    try {
      const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']) }
      const a = path.join(tmp, 'before.png'), b = path.join(tmp, 'after.png')
      fs.writeFileSync(a, 'png1')
      fs.writeFileSync(b, 'png2')
      let called = false
      const res = await runMedia(['analyze', a, b, '--dry-run'], {
        env,
        home: tmp,
        run: () => { called = true; return { status: 0 } },
      })
      assert.equal(called, false)
      assert.equal(res.code, 0)
      assert.equal(res.out.state, 'dry-run')
      assert.equal(res.out.mode, 'visual-diff')
      assert.equal(res.out.model, DEFAULT_MODEL)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runs YouTube clip -> ffmpeg -> agy, shifts timestamps, and cleans up temp dir', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    let observedTmpDir = null
    const calls = []
    try {
      const env = { PATH: tmp, ...makeFakeTools(tmp) }
      const run = (bin, args, opts) => {
        calls.push({ bin: path.basename(bin), args, cwd: opts.cwd })
        observedTmpDir = path.dirname(opts.cwd)
        if (path.basename(bin) === 'ffprobe') return probed('video', 'audio')
        if (path.basename(bin) === 'yt-dlp') {
          fs.writeFileSync(path.join(opts.cwd, 'src.mp4'), 'raw-video')
          return { status: 0, stdout: '', stderr: '' }
        }
        if (path.basename(bin) === 'ffmpeg') {
          fs.writeFileSync(args.at(-1), 'compact-video')
          return { status: 0, stdout: 'frame=180\nout_time_us=180000000\nprogress=end\n', stderr: '' }
        }
        if (path.basename(bin) === 'agy') {
          const ji = args.indexOf('--json-schema')
          assert.ok(fs.existsSync(args[ji + 1]))
          return {
            status: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              duration_seconds: 12.3,
              usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50 },
              structured_output: {
                mode: 'youtube',
                summary: 'Demo clip',
                timeline: [{ location: '00:10-00:25', kind: 'code', on_screen: 'const x = 1', spoken: 'set x' }],
                artifacts_shown: [{ location: '00:10', type: 'code', content: 'const x = 1' }],
                verbal_only_claims: [{ location: '00:20', claim: 'fast' }],
                cannot_see_or_verify: [],
              },
            }),
            stderr: '',
          }
        }
        throw new Error(`unexpected binary: ${bin}`)
      }

      const res = await runMedia(['analyze', 'https://www.youtube.com/watch?v=hwP7WQkmECE', '--clip', '02:00-05:00'], {
        env,
        home: tmp,
        run,
      })

      assert.equal(res.code, 0)
      assert.equal(res.out.state, 'ok')
      assert.equal(res.out.clip, '02:00-05:00')
      assert.equal(res.out.report.timeline[0].location, '02:10-02:25')
      assert.equal(res.out.report.artifacts_shown[0].location, '02:10')
      assert.equal(res.out.report.verbal_only_claims[0].location, '02:20')
      assert.deepEqual(calls.map(c => c.bin), ['yt-dlp', 'ffprobe', 'ffmpeg', 'agy'])
      // yt-dlp received -- before URL and no --force-keyframes-at-cuts
      assert.ok(calls[0].args.includes('--'))
      assert.ok(!calls[0].args.includes('--force-keyframes-at-cuts'))
      // The user's yt-dlp config cannot change the run, one entry of a playlist is the most it
      // fetches, and it merges with the ffmpeg this script found.
      assert.ok(calls[0].args.includes('--ignore-config'))
      assert.equal(argAfter(calls[0].args, '--playlist-items'), '1')
      assert.equal(argAfter(calls[0].args, '--ffmpeg-location'), env.TECH_LEAD_FFMPEG_BIN)
      // Temp dir must be deleted in finally
      assert.ok(observedTmpDir && !fs.existsSync(observedTmpDir))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('cleans up temp dir even when agy fails', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    let observedTmpDir = null
    try {
      const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']) }
      const img = path.join(tmp, 'screen.png')
      fs.writeFileSync(img, 'png')
      const res = await runMedia(['analyze', img], {
        env,
        home: tmp,
        run: (_bin, _args, opts) => {
          observedTmpDir = path.dirname(opts.cwd)
          return { status: 1, stdout: '', stderr: 'authentication required' }
        },
      })
      assert.equal(res.code, 1)
      assert.equal(res.out.state, 'error')
      assert.equal(res.out.error, 'agy-failed')
      assert.match(res.out.detail, /authentication required/)
      assert.ok(observedTmpDir && !fs.existsSync(observedTmpDir))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('gives agy copies in a private temp folder and locks it to that folder', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']) }
    const home = path.join(tmp, 'home')
    for (const d of ['home', 'a', 'b']) fs.mkdirSync(path.join(tmp, d))
    const inputs = ['a', 'b'].map(d => path.join(tmp, d, 'shot (1).png'))
    inputs.forEach((f, i) => fs.writeFileSync(f, `png${i}`))
    let seen = null
    const res = await runMedia(['analyze', ...inputs], {
      env,
      home,
      run: (_bin, args, opts) => {
        const files = argAfter(args, '-p').match(/^- .*$/gm).map(l => l.slice(2))
        seen = {
          args,
          cwd: opts.cwd,
          tmpdir: opts.env.TMPDIR,
          mode: fs.statSync(path.dirname(opts.cwd)).mode & 0o777,
          files,
          links: files.map(f => fs.lstatSync(f).isSymbolicLink()),
          contents: files.map(f => fs.readFileSync(f, 'utf8')),
        }
        return agySuccess('visual-diff')
      },
    })
    assert.equal(res.code, 0, JSON.stringify(res.out))
    assert.ok(!seen.args.includes('--add-dir'))
    assert.ok(!seen.args.includes('--dangerously-skip-permissions'))
    assert.equal(seen.mode, 0o700)
    assert.deepEqual(seen.files, [path.join(seen.cwd, '1-shot_1_.png'), path.join(seen.cwd, '2-shot_1_.png')])
    assert.deepEqual(seen.links, [false, false])
    assert.deepEqual(seen.contents, ['png0', 'png1'])
    // The literal rules, not the constant they come from.
    const { permissions, ...modes } = JSON.parse(argAfter(seen.args, '--settings'))
    assert.deepEqual(modes, { agentMode: '', toolPermission: 'request-review', allowNonWorkspaceAccess: false })
    assert.deepEqual(permissions.allow, [`read_file(${seen.cwd})`])
    assert.deepEqual(permissions.deny.slice(0, 6), ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'])
    // agy opens the system temp folder without a rule, so it is denied and the run is not in it.
    const closed = permissions.deny.slice(6)
    for (const d of [home, os.tmpdir(), fs.realpathSync(os.tmpdir()), '/tmp', fs.realpathSync('/tmp'), path.join(path.dirname(seen.cwd), 'work')]) assert.ok(closed.includes(`read_file(${d})`), d)
    for (const rule of closed) assert.ok(!`${seen.cwd}/`.startsWith(`${rule.slice('read_file('.length, -1)}/`), `${rule} blocks the input`)
    assert.equal(seen.tmpdir, seen.cwd)
    assert.ok(!fs.existsSync(path.dirname(seen.cwd)))
    assert.deepEqual(inputs.map(f => fs.readFileSync(f, 'utf8')), ['png0', 'png1'], 'the originals stay')
  }))

  it('does not deny the home folder when the temp folder is inside it', () => withTmp(async tmp => {
    assert.ok(!media.agySettings(path.join(tmp, 'x', 'run'), tmp).permissions.deny.includes(`read_file(${tmp})`))
  }))

  it('names a blocked action instead of passing on the advice to skip permissions', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']) }
    const img = path.join(tmp, 'a.png')
    fs.writeFileSync(img, 'png')
    // What agy 1.6.4 returned when an image made the model read a file in /tmp.
    const envelope = { status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] }
    const res = await runMedia(['analyze', img], {
      env,
      home: tmp,
      run: () => ({ status: 0, stdout: JSON.stringify(envelope), stderr: 're-run with --dangerously-skip-permissions' }),
    })
    assert.equal(res.code, 1)
    assert.equal(res.out.error, 'blocked-action')
    assert.match(res.out.detail, /read_file/)
    assert.doesNotMatch(res.out.detail, /skip-permissions/)
    assert.match(res.out.detail, /can be a wrong turn of the model/, 'a denied action does not prove an attack')
  }))

  it('sends an extracted track and nothing else for --audio-only, whatever the name or mode', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    for (const f of ['call.mp4', 'call.ogg']) fs.writeFileSync(path.join(tmp, f), 'pictures')
    const local = f => path.join(tmp, f)
    const cases = [
      ['audio', local('call.mp4'), '--mode', 'video', '--audio-only'],
      ['audio', local('call.ogg'), '--audio-only'],
      ['audio', local('call.ogg'), '--mode', 'audio', '--audio-only'],
      ['audio', local('call.ogg')], // no flag, but ffprobe finds pictures in it
      ['youtube', 'https://youtu.be/abc', '--audio-only'],
    ]
    // Also a file that is sound only: its cover art and tags would go out with it.
    for (const [[mode, ...argv], streams] of [...cases.map(c => [c, ['video', 'audio']]), [cases[1], ['audio']]]) {
      let readable = null
      const { run, calls } = fakeRun({
        ffprobe: probed(...streams),
        // The combined-stream fallback: the download still holds the pictures.
        'yt-dlp': (_args, opts) => { fs.writeFileSync(path.join(opts.cwd, 'src.mp4'), 'pictures'); return { status: 0, stdout: '', stderr: '' } },
        ffmpeg: args => { fs.writeFileSync(args.at(-1), 'sound'); return converted },
        agy: (_args, opts) => { readable = fs.readdirSync(opts.cwd).sort(); return agySuccess(mode) },
      })
      const res = await runMedia(['analyze', ...argv], { env, home: tmp, run })
      assert.equal(res.code, 0, `${argv}: ${JSON.stringify(res.out)}`)
      assert.equal(res.out.mode, mode)
      assert.deepEqual(readable, ['prepared.m4a', 'schema.json'], argv.join(' '))
      const { args } = calls.find(c => c.name === 'ffmpeg')
      assert.ok(!args.includes('0:V:0'), 'no picture stream is mapped')
      assert.equal(argAfter(args, '-map'), '0:a:0')
      assert.equal(argAfter(args, '-map_metadata'), '-1')
    }
  }))

  it('refuses extra recordings and empty files without running anything', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy', 'ffmpeg']) }
    const [a, b, empty] = ['a.mp4', 'b.mp4', 'empty.png'].map(f => path.join(tmp, f))
    fs.writeFileSync(a, 'a')
    fs.writeFileSync(b, 'b')
    fs.writeFileSync(empty, '')
    let calls = 0
    const run = () => { calls++; return agySuccess('video') }
    for (const argv of [['analyze', a, b, '--mode', 'video'], ['analyze', empty]]) {
      const res = await runMedia(argv, { env, home: tmp, run })
      assert.equal(res.code, 2, JSON.stringify(res.out))
    }
    assert.equal(calls, 0)
  }))

  it('refuses a clip in which ffmpeg found nothing, and keeps the end of a tool error', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const src = path.join(tmp, 'a.mp4')
    fs.writeFileSync(src, 'a')
    let result = null, agyRuns = 0
    const run = bin => {
      if (path.basename(bin) === 'agy') { agyRuns++; return agySuccess('video') }
      if (path.basename(bin) === 'ffprobe') return probed('video')
      return result
    }
    const analyze = () => runMedia(['analyze', src, '--clip', '01:00-01:05'], { env, home: tmp, run })
    // What ffmpeg 9 reports for a clip past the end, and for one past the end of the pictures only.
    for (const stdout of ['frame=0\nout_time_us=N/A\nprogress=end\n', 'frame=0\nout_time_us=5000000\nprogress=end\n']) {
      result = { status: 0, stdout, stderr: '' }
      const res = await analyze()
      assert.equal(res.out.error, 'empty-media', JSON.stringify(res.out))
      assert.match(res.out.detail, /01:00-01:05/)
    }
    result = { status: 1, stdout: '', stderr: `${'banner '.repeat(200)}the reason` }
    assert.match((await analyze()).out.detail, /the reason$/)
    assert.equal(agyRuns, 0)
  }))

  it('refuses a flag whose value is missing before it touches an input', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const src = path.join(tmp, 'a.mp4')
    fs.writeFileSync(src, 'a')
    const { run, calls } = fakeRun({ ffprobe: probed('video'), ffmpeg: converted, agy: agySuccess('video') })
    for (const argv of [['--question', '--dry-run'], ['--question', '--audio-only'], ['--model', '--deep'], ['--question'], ['--question=']]) {
      const res = await runMedia(['analyze', src, ...argv], { env, home: tmp, run })
      assert.equal(res.out.error, 'usage', argv.join(' '))
      assert.match(res.out.detail, /requires a value/)
    }
    assert.deepEqual(calls, [])
    const { opts } = parseAnalyzeArgs([src, '--question=--dry-run = what?', '--fps=2', '--dry-run'])
    assert.deepEqual([opts.question, opts.fps, opts.dryRun], ['--dry-run = what?', 2, true])
  }))

  it('refuses a symlink and names the real file, and checks the extension with an explicit mode', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const secret = path.join(tmp, 'secret.png'), link = path.join(tmp, 'shot.png'), dangling = path.join(tmp, 'gone.png'), text = path.join(tmp, 'notes.txt')
    fs.writeFileSync(secret, 'private')
    fs.writeFileSync(text, 'private')
    fs.symlinkSync(secret, link)
    fs.symlinkSync(path.join(tmp, 'nowhere.png'), dangling)
    const { run, calls } = fakeRun({ agy: agySuccess('visual-diff') })
    const analyze = (...argv) => runMedia(['analyze', ...argv], { env, home: tmp, run })
    const viaLink = await analyze(link)
    assert.equal(viaLink.out.error, 'symlink-input')
    assert.ok(viaLink.out.detail.includes(secret), viaLink.out.detail)
    assert.match((await analyze(dangling)).out.detail, /nowhere\.png, which does not exist/)
    for (const mode of ['doc', 'visual-diff', 'video', 'audio']) {
      const res = await analyze(text, '--mode', mode)
      assert.equal(res.out.error, 'invalid-input', mode)
      assert.equal(res.code, 2)
    }
    assert.deepEqual(calls, [])
  }))

  it('mixes several audio tracks, and warns when only the first one could be used', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const src = path.join(tmp, 'call.mp4')
    fs.writeFileSync(src, 'small enough to go out as it is')
    let mixWorks = true
    const analyze = async () => {
      const fake = fakeRun({
        ffprobe: probed('video', 'audio', 'audio'),
        ffmpeg: args => (args.includes('-filter_complex') && !mixWorks ? { status: 1, stdout: '', stderr: 'no mix' } : converted),
        agy: agySuccess('video'),
      })
      const res = await runMedia(['analyze', src], { env, home: tmp, run: fake.run })
      assert.equal(res.code, 0, JSON.stringify(res.out))
      return { warnings: res.out.warnings, ffmpeg: fake.calls.filter(c => c.name === 'ffmpeg').map(c => c.args) }
    }
    const mixed = await analyze()
    assert.equal(mixed.ffmpeg.length, 1)
    assert.match(argAfter(mixed.ffmpeg[0], '-filter_complex'), /^\[0:a:0\]\[0:a:1\]amix=inputs=2/)
    assert.deepEqual(mixed.warnings, [])
    mixWorks = false
    const first = await analyze()
    assert.equal(first.ffmpeg.length, 2)
    assert.match(first.warnings.join(), /2 audio tracks.*only the first/)
  }))

  it('says so when it could not look at the tracks of a file it sends unchanged', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']), TECH_LEAD_FFPROBE_BIN: path.join(tmp, 'missing') }
    const src = path.join(tmp, 'a.mp4')
    fs.writeFileSync(src, 'a')
    const res = await runMedia(['analyze', src], { env, home: tmp, run: fakeRun({ agy: agySuccess('video') }).run })
    assert.equal(res.code, 0, JSON.stringify(res.out))
    assert.match(res.out.warnings.join(), /ffprobe is not installed/)
  }))

  it('returns ok only for a finished run with a usable report', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const img = path.join(tmp, 'a.png')
    fs.writeFileSync(img, 'png')
    const analyze = answer => runMedia(['analyze', img], { env, home: tmp, run: fakeRun({ agy: answer }).run })
    const good = reportFor('visual-diff')
    const bad = {
      'exit code 2': { ...agySuccess('visual-diff'), status: 2 },
      'empty report': agySuccess('visual-diff', { structured_output: {} }),
      'blank output': { status: 0, stdout: ' \n', stderr: '' },
      'blank summary': agySuccess('visual-diff', { structured_output: { ...good, summary: ' ' } }),
      'wrong mode': agySuccess('visual-diff', { structured_output: { ...good, mode: 'video' } }),
      'text for a list': agySuccess('visual-diff', { structured_output: { ...good, timeline: 'none' } }),
      'item without a location': agySuccess('visual-diff', { structured_output: { ...good, verbal_only_claims: [{ claim: 'x' }] } }),
    }
    for (const [what, answer] of Object.entries(bad)) {
      const res = await analyze(answer)
      assert.equal(res.code, 1, what)
      assert.equal(res.out.state, 'error', what)
      assert.ok(res.out.detail, what)
    }
    const partial = await analyze(agySuccess('visual-diff', { denied_actions: [{ action: 'read_file' }, { action: 'read_file' }] }))
    assert.equal(partial.code, 0)
    assert.deepEqual(partial.out.denied_actions, ['read_file'])
    assert.match(partial.out.warnings.join(), /refused.*read_file/)
  }))

  it('stops when the run folder cannot be made, without falling back to the temp folder', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const img = path.join(tmp, 'a.png')
    fs.writeFileSync(img, 'png')
    const { run, calls } = fakeRun({ agy: agySuccess('visual-diff') })
    const res = await runMedia(['analyze', img], { env, home: tmp, run, runRoot: path.join(tmp, 'missing') })
    assert.equal(res.code, 1)
    assert.equal(res.out.error, 'no-run-folder')
    assert.deepEqual(calls, [])
  }))

  it('returns the report with a warning when the run folder cannot be deleted', { skip: process.getuid?.() === 0 ? 'root can delete everything' : false }, () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const img = path.join(tmp, 'a.png')
    fs.writeFileSync(img, 'png')
    let stuck = null
    const agy = (_args, opts) => {
      stuck = path.join(opts.cwd, 'stuck')
      fs.mkdirSync(stuck)
      fs.writeFileSync(path.join(stuck, 'f'), '')
      fs.chmodSync(stuck, 0o500)
      return agySuccess('visual-diff')
    }
    try {
      const res = await runMedia(['analyze', img], { env, home: tmp, run: fakeRun({ agy }).run })
      assert.equal(res.code, 0, JSON.stringify(res.out))
      assert.equal(res.out.report.summary, 'ok')
      const runDir = path.dirname(path.dirname(stuck))
      assert.ok(res.out.warnings.some(w => w.includes(runDir)), JSON.stringify(res.out.warnings))
    } finally {
      fs.chmodSync(stuck, 0o700)
      fs.rmSync(path.dirname(path.dirname(stuck)), { recursive: true, force: true })
    }
  }))

  it('keeps the environment and error details of the tools out of the result', () => withTmp(async tmp => {
    const secrets = { MY_API_KEY: 'k-1', HTTPS_PROXY: 'http://user:pw@proxy:1', https_proxy: 'http://proxy:2' }
    const env = { PATH: tmp, HOME: tmp, LANG: 'en_US.UTF-8', ...secrets, ...makeFakeTools(tmp) }
    let agyAnswer = agySuccess('youtube')
    const fake = fakeRun({
      'yt-dlp': (_args, opts) => { fs.writeFileSync(path.join(opts.cwd, 'src.mp4'), 'x'); return { status: 0, stdout: '', stderr: '' } },
      ffprobe: probed('video', 'audio'),
      ffmpeg: converted,
      agy: () => agyAnswer,
    })
    const analyze = () => runMedia(['analyze', 'https://youtu.be/abc'], { env, home: tmp, run: fake.run })
    assert.equal((await analyze()).code, 0)
    const envOf = name => fake.calls.find(c => c.name === name).opts.env
    for (const name of ['ffmpeg', 'ffprobe']) assert.deepEqual(Object.keys(envOf(name)).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR'], name)
    assert.deepEqual(Object.keys(envOf('yt-dlp')).sort(), ['HOME', 'HTTPS_PROXY', 'LANG', 'PATH', 'TMPDIR', 'https_proxy'])
    assert.equal(envOf('agy').MY_API_KEY, 'k-1', 'agy keeps the full environment')

    agyAnswer = { status: 1, stdout: JSON.stringify({ status: 'ERROR', error: { message: 'quota', code: 429, request: { token: 'k-1' } } }), stderr: '' }
    assert.equal((await analyze()).out.detail, 'quota (429)')
    agyAnswer = { status: 1, stdout: JSON.stringify({ status: 'ERROR', error: 'x'.repeat(5000) }), stderr: '' }
    assert.ok((await analyze()).out.detail.length <= 501)
    agyAnswer = { status: 1, stdout: '', stderr: 'cannot reach http://user:pw@proxy:1' }
    assert.equal((await analyze()).out.detail, 'cannot reach http://***@proxy:1')
  }))
})

// The real ffmpeg on generated files; only agy is faked.
const noFfmpeg = ['ffmpeg', 'ffprobe'].some(t => spawnSync(t, ['-version']).error) && 'ffmpeg or ffprobe is not installed'
describe('gemini-media with the real ffmpeg', { skip: noFfmpeg }, () => {
  const ffmpeg = (...args) => {
    const res = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    return res
  }
  // Runs the script up to agy and returns the result with what `look` saw in the prepared file.
  const analyze = async (tmp, mode, argv, look = () => null) => {
    const env = { ...process.env, ...makeFakeTools(tmp, ['agy']) }
    let seen = null
    const run = (bin, args, opts) => {
      if (path.basename(bin) !== 'agy') return media.runCmd(bin, args, opts)
      seen = look(path.join(opts.cwd, fs.readdirSync(opts.cwd).find(f => f !== 'schema.json')))
      return agySuccess(mode)
    }
    return { ...await runMedia(['analyze', ...argv], { env, home: tmp, run }), seen }
  }
  // Everything ffprobe knows about a file, as text.
  const describeFile = f => spawnSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', f], { encoding: 'utf8' }).stdout

  it('scales the short side and refuses a clip past the end', () => withTmp(async tmp => {
    const src = path.join(tmp, 'phone.mp4')
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=d=2:s=180x320:r=10', src)
    const good = await analyze(tmp, 'video', [src, '--clip', '00:00-00:01', '--height', '144'], describeFile)
    assert.equal(good.code, 0, JSON.stringify(good.out))
    assert.match(good.seen, /width=144\nheight=256\n/)
    const past = await analyze(tmp, 'video', [src, '--clip', '01:00-01:05'])
    assert.equal(past.out.error, 'empty-media', JSON.stringify(past.out))
  }))

  it('mixes both tracks and drops the metadata', () => withTmp(async tmp => {
    const src = path.join(tmp, 'call.mp4')
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=d=2:s=64x64:r=5', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-f', 'lavfi', '-i', 'sine=f=2000:d=2',
      '-map', '0', '-map', '1', '-map', '2', '-metadata', 'comment=SECRET', '-metadata:s:a:0', 'handler_name=SECRET', src)
    assert.match(describeFile(src), /SECRET/)
    const level = (file, hz) => Number(spawnSync('ffmpeg', ['-nostdin', '-i', file, '-af', `bandpass=f=${hz}:w=50,volumedetect`, '-vn', '-f', 'null', '-'], { encoding: 'utf8' }).stderr.match(/mean_volume: (\S+)/)[1])
    const res = await analyze(tmp, 'audio', [src, '--audio-only'], f => ({ text: describeFile(f), low: level(f, 440), high: level(f, 2000) }))
    assert.equal(res.code, 0, JSON.stringify(res.out))
    assert.doesNotMatch(res.seen.text, /SECRET|codec_type=video/)
    assert.ok(res.seen.low > -40 && res.seen.high > -40, JSON.stringify(res.seen))
  }))

  it('does not follow a list of other files, with or without conversion', () => withTmp(async tmp => {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=d=1:s=64x64:r=5', path.join(tmp, 'private.mp4'))
    const list = path.join(tmp, 'list.mp4')
    fs.writeFileSync(list, 'ffconcat version 1.0\nfile private.mp4\n')
    ffmpeg('-i', list, '-f', 'null', '-') // ffmpeg on its own does follow it
    for (const argv of [[list], [list, '--fps', '1']]) {
      const res = await analyze(tmp, 'video', argv, () => 'reached agy')
      assert.equal(res.out.error, 'invalid-media', JSON.stringify(res.out))
      assert.equal(res.seen, null)
    }
  }))

  it('limits every ffmpeg and ffprobe call to local media files', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp) }
    const src = path.join(tmp, 'a.mp4')
    fs.writeFileSync(src, 'a')
    const { run, calls } = fakeRun({ ffprobe: probed('video'), ffmpeg: converted, agy: agySuccess('video') })
    await runMedia(['analyze', src, '--fps', '1'], { env, home: tmp, run })
    for (const { name, args } of calls.filter(c => c.name !== 'agy')) {
      assert.equal(argAfter(args, '-protocol_whitelist'), 'file', name)
      assert.doesNotMatch(argAfter(args, '-format_whitelist'), /concat|hls|dash|image2/, name)
      assert.ok(args.indexOf('-format_whitelist') < args.indexOf(src), `${name}: an input option comes before the input`)
    }
  }))
})

// Real processes: a fake agy that starts a child of its own, which ignores SIGTERM.
describe('gemini-media stops cleanly', { skip: process.platform === 'win32' }, () => {
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  const until = async (what, fn) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(25)) { const v = fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const writeStubborn = (dir, then = 'wait') => {
    const bin = path.join(dir, 'agy'), pids = path.join(dir, 'pids')
    fs.writeFileSync(bin, `#!/bin/sh
(trap '' TERM INT HUP; while :; do sleep 0.2; done) &
echo "$$ $! $PWD" > '${pids}.tmp'; mv '${pids}.tmp' '${pids}'
${then}
`, { mode: 0o755 })
    return {
      bin,
      started: () => {
        if (!fs.existsSync(pids)) return null
        const [sh, child, cwd] = fs.readFileSync(pids, 'utf8').trim().split(' ')
        return { pids: [Number(sh), Number(child)], cwd }
      },
    }
  }
  const killLeft = pids => { for (const p of pids || []) try { process.kill(p, 'SIGKILL') } catch { /* gone */ } }

  for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
    it(`${sig} leaves no temp folder and no child process`, () => withTmp(async tmp => {
      const { bin, started } = writeStubborn(tmp)
      const img = path.join(tmp, 'a.png')
      fs.writeFileSync(img, 'png')
      const child = spawn(process.execPath, [SCRIPT, 'analyze', img], {
        env: { ...process.env, TECH_LEAD_AGY_BIN: bin },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      let stdout = ''
      child.stdout.on('data', d => { stdout += d })
      const exited = new Promise(resolve => child.on('exit', resolve))
      let run = null
      try {
        run = await until('the fake agy', started)
        assert.match(path.basename(path.dirname(run.cwd)), /^tech-lead-media-/)
        assert.ok(fs.existsSync(run.cwd))
        child.kill(sig)
        assert.equal(await exited, code)
        assert.ok(!fs.existsSync(path.dirname(run.cwd)))
        await until('the processes to end', () => !run.pids.some(alive))
        assert.equal(JSON.parse(stdout).error, 'interrupted')
      } finally {
        child.kill('SIGKILL')
        killLeft(run?.pids)
      }
    }))
  }

  for (const code of [0, 3]) {
    it(`a helper that outlives a tool with exit ${code} is stopped, and the output stays`, () => withTmp(async tmp => {
      const { bin, started } = writeStubborn(tmp, `echo report; exit ${code}`)
      let run = null
      try {
        const res = await media.runCmd(bin, [], { cwd: tmp, timeoutMs: 15_000, graceMs: 200 })
        run = started()
        assert.deepEqual([res.status, res.stdout, res.error], [code, 'report\n', undefined])
        await until('the helper to end', () => !run.pids.some(alive))
      } finally {
        killLeft(run?.pids ?? started()?.pids)
      }
    }))
  }

  it('a timeout ends the whole process group', () => withTmp(async tmp => {
    const { bin, started } = writeStubborn(tmp)
    let run = null
    try {
      const res = await media.runCmd(bin, [], { cwd: tmp, timeoutMs: 2000, graceMs: 200 })
      run = started()
      assert.ok(run, 'the fake agy never started')
      assert.match(res.error.message, /timed out/)
      await until('the processes to end', () => !run.pids.some(alive))
    } finally {
      killLeft(run?.pids)
    }
  }))
})

describe('gemini-media skill file', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'media', 'SKILL.md'), 'utf8')

  it('quotes the argument hint, which is invalid YAML without quotes', () => {
    assert.match(skill, /^argument-hint: "\[.*\] \[.*\]"$/m)
  })

  it('shows every argument the user supplies in single quotes', () => {
    const example = skill.match(/```sh\n(node [^`]*analyze[^`]*)```/)[1]
    for (const flag of ['--question', '--clip']) assert.match(example, new RegExp(`${flag} '`))
    assert.match(example, /analyze '<input>'/)
    // The plugin path is the one thing the shell has to expand.
    assert.deepEqual(example.match(/"[^"]*"/g), ['"${CLAUDE_PLUGIN_ROOT}/scripts/gemini-media.mjs"'])
    assert.ok(skill.includes(`'\\''`), 'says how to write a quote inside single quotes')
  })
})
