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
const EMPTY_REPORT = { mode: 'video', summary: 'ok', timeline: [], artifacts_shown: [], verbal_only_claims: [], cannot_see_or_verify: [] }
const agySuccess = report => ({ status: 0, stdout: JSON.stringify({ status: 'SUCCESS', structured_output: report }), stderr: '' })
const argAfter = (args, flag) => args[args.indexOf(flag) + 1]

// A temp folder for one test, removed afterwards. The real path, as the script reports it.
async function withTmp(fn) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-')))
  try { return await fn(tmp) } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}

function makeFakeTools(dir, names = ['agy', 'yt-dlp', 'ffmpeg']) {
  const env = {}
  const map = { agy: 'TECH_LEAD_AGY_BIN', 'yt-dlp': 'TECH_LEAD_YTDLP_BIN', ffmpeg: 'TECH_LEAD_FFMPEG_BIN' }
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
    assert.deepEqual(requiredTools({ mode: 'youtube', inputs: ['https://youtu.be/a'], opts: { audioOnly: false, clip: null, fps: null } }), ['agy', 'yt-dlp', 'ffmpeg'])
    assert.deepEqual(requiredTools({ mode: 'visual-diff', inputs: ['/a.png', '/b.png'], opts: { audioOnly: false, clip: null, fps: null } }), ['agy'])
    assert.deepEqual(requiredTools({ mode: 'video', inputs: ['/a.mp4'], opts: { audioOnly: false, clip: null, fps: null }, fileSizes: [100_000] }), ['agy'])
    assert.deepEqual(requiredTools({ mode: 'video', inputs: ['/a.mp4'], opts: { audioOnly: false, clip: null, fps: null }, fileSizes: [10_000_000] }), ['agy', 'ffmpeg'])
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
      const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy', 'yt-dlp', 'ffmpeg']) }
      const fakeRun = (bin, args, opts) => {
        calls.push({ bin: path.basename(bin), args, cwd: opts.cwd })
        observedTmpDir = opts.cwd
        if (path.basename(bin) === 'yt-dlp') {
          fs.writeFileSync(path.join(opts.cwd, 'src.mp4'), 'raw-video')
          return { status: 0, stdout: '', stderr: '' }
        }
        if (path.basename(bin) === 'ffmpeg') {
          fs.writeFileSync(path.join(opts.cwd, 'prepared.mp4'), 'compact-video')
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
        run: fakeRun,
      })

      assert.equal(res.code, 0)
      assert.equal(res.out.state, 'ok')
      assert.equal(res.out.clip, '02:00-05:00')
      assert.equal(res.out.report.timeline[0].location, '02:10-02:25')
      assert.equal(res.out.report.artifacts_shown[0].location, '02:10')
      assert.equal(res.out.report.verbal_only_claims[0].location, '02:20')
      assert.deepEqual(calls.map(c => c.bin), ['yt-dlp', 'ffmpeg', 'agy'])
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
          observedTmpDir = opts.cwd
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
          mode: fs.statSync(opts.cwd).mode & 0o777,
          files,
          links: files.map(f => fs.lstatSync(f).isSymbolicLink()),
          contents: files.map(f => fs.readFileSync(f, 'utf8')),
        }
        return agySuccess(EMPTY_REPORT)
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
    for (const d of [home, os.tmpdir(), fs.realpathSync(os.tmpdir()), '/tmp', fs.realpathSync('/tmp')]) assert.ok(closed.includes(`read_file(${d})`), d)
    for (const rule of closed) assert.ok(!`${seen.cwd}/`.startsWith(`${rule.slice('read_file('.length, -1)}/`), `${rule} blocks the input`)
    assert.equal(seen.tmpdir, seen.cwd)
    assert.ok(!fs.existsSync(seen.cwd))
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
  }))

  it('sends an extracted track, never the video, for --mode video --audio-only', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy', 'ffmpeg']) }
    const clip = path.join(tmp, 'call.mp4')
    fs.writeFileSync(clip, 'pictures')
    let prompt = null
    const res = await runMedia(['analyze', clip, '--mode', 'video', '--audio-only'], {
      env,
      home: tmp,
      run: (bin, args) => {
        if (path.basename(bin) === 'ffmpeg') {
          assert.ok(args.includes('-vn'))
          fs.writeFileSync(args.at(-1), 'sound')
          return { status: 0, stdout: 'out_time_us=3000000\nprogress=end\n', stderr: '' }
        }
        prompt = argAfter(args, '-p')
        return agySuccess(EMPTY_REPORT)
      },
    })
    assert.equal(res.code, 0, JSON.stringify(res.out))
    assert.equal(res.out.mode, 'audio')
    assert.match(prompt, /prepared\.m4a/)
    assert.doesNotMatch(prompt, /\.mp4/)
  }))

  it('refuses extra recordings and empty files without running anything', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy', 'ffmpeg']) }
    const [a, b, empty] = ['a.mp4', 'b.mp4', 'empty.png'].map(f => path.join(tmp, f))
    fs.writeFileSync(a, 'a')
    fs.writeFileSync(b, 'b')
    fs.writeFileSync(empty, '')
    let calls = 0
    const run = () => { calls++; return agySuccess(EMPTY_REPORT) }
    for (const argv of [['analyze', a, b, '--mode', 'video'], ['analyze', empty]]) {
      const res = await runMedia(argv, { env, home: tmp, run })
      assert.equal(res.code, 2, JSON.stringify(res.out))
    }
    assert.equal(calls, 0)
  }))

  it('refuses a clip in which ffmpeg found nothing, and keeps the end of a tool error', () => withTmp(async tmp => {
    const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy', 'ffmpeg']) }
    const src = path.join(tmp, 'a.mp4')
    fs.writeFileSync(src, 'a')
    let result = null, agyRuns = 0
    const run = bin => {
      if (path.basename(bin) === 'agy') { agyRuns++; return agySuccess(EMPTY_REPORT) }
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

  it('prepares real recordings: short side scaled, clip past the end refused', { skip: spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg is not installed' : false }, () => withTmp(async tmp => {
    const src = path.join(tmp, 'phone.mp4')
    const made = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=d=2:s=180x320:r=10', src])
    assert.equal(made.status, 0, String(made.stderr))
    const env = { ...process.env, ...makeFakeTools(tmp, ['agy']) }
    let banner = null
    const run = (bin, args, opts) => {
      if (path.basename(bin) !== 'agy') return media.runCmd(bin, args, opts)
      // ffmpeg without an output prints the stream sizes and exits 1.
      banner = String(spawnSync('ffmpeg', ['-hide_banner', '-i', path.join(opts.cwd, 'prepared.mp4')]).stderr)
      return agySuccess(EMPTY_REPORT)
    }
    const good = await runMedia(['analyze', src, '--clip', '00:00-00:01', '--height', '144'], { env, home: tmp, run })
    assert.equal(good.code, 0, JSON.stringify(good.out))
    assert.match(banner, /\b144x256\b/)
    banner = null
    const past = await runMedia(['analyze', src, '--clip', '01:00-01:05'], { env, home: tmp, run })
    assert.equal(past.out.error, 'empty-media', JSON.stringify(past.out))
    assert.equal(banner, null)
  }))
})

// Real processes: a fake agy that starts a child of its own, which ignores SIGTERM.
describe('gemini-media stops cleanly', { skip: process.platform === 'win32' }, () => {
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  const until = async (what, fn) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(25)) { const v = fn(); if (v) return v }
    throw new Error(`timed out waiting for ${what}`)
  }
  const writeStubborn = dir => {
    const bin = path.join(dir, 'agy'), pids = path.join(dir, 'pids')
    fs.writeFileSync(bin, `#!/bin/sh
(trap '' TERM INT HUP; while :; do sleep 0.2; done) &
echo "$$ $! $PWD" > '${pids}.tmp'; mv '${pids}.tmp' '${pids}'
wait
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
        assert.match(path.basename(run.cwd), /^tech-lead-media-/)
        assert.ok(fs.existsSync(run.cwd))
        child.kill(sig)
        assert.equal(await exited, code)
        assert.ok(!fs.existsSync(run.cwd))
        await until('the processes to end', () => !run.pids.some(alive))
        assert.equal(JSON.parse(stdout).error, 'interrupted')
      } finally {
        child.kill('SIGKILL')
        killLeft(run?.pids)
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
