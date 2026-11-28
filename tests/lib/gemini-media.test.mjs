// tests/lib/gemini-media.test.mjs
// Unit tests for scripts/gemini-media.mjs — zero network calls, zero live agy runs.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AGY_READ_ONLY_SETTINGS,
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
} from '../../scripts/gemini-media.mjs'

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
  })

  it('frames media as untrusted data in the prompt', () => {
    const p = buildPrompt({ mode: 'youtube', files: ['/tmp/p.mp4'], question: 'Find JSON', audioOnly: false, clip: parseClip('02:00-05:00'), fps: 1 })
    assert.match(p, /UNTRUSTED DATA/)
    assert.match(p, /Find JSON/)
    assert.match(p, /trimmed clip of 180s/)
  })

  it('computes required tools accurately', () => {
    assert.deepEqual(requiredTools({ mode: 'youtube', inputs: ['https://youtu.be/a'], opts: { audioOnly: false, clip: null, fps: null } }), ['agy', 'yt-dlp', 'ffmpeg'])
    assert.deepEqual(requiredTools({ mode: 'visual-diff', inputs: ['/a.png', '/b.png'], opts: { audioOnly: false, clip: null, fps: null } }), ['agy'])
    assert.deepEqual(requiredTools({ mode: 'video', inputs: ['/a.mp4'], opts: { audioOnly: false, clip: null, fps: null }, fileSizes: [100_000] }), ['agy'])
    assert.deepEqual(requiredTools({ mode: 'video', inputs: ['/a.mp4'], opts: { audioOnly: false, clip: null, fps: null }, fileSizes: [10_000_000] }), ['agy', 'ffmpeg'])
  })
})

describe('gemini-media runMedia execution', () => {
  it('returns exit 3 unavailable when agy is missing on check', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    try {
      const res = runMedia(['check'], { env: { PATH: tmp }, home: tmp })
      assert.equal(res.code, 3)
      assert.equal(res.out.state, 'unavailable')
      assert.equal(res.out.tools.agy, null)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports --dry-run on local screenshots without spawning agy', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    try {
      const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']) }
      const a = path.join(tmp, 'before.png'), b = path.join(tmp, 'after.png')
      fs.writeFileSync(a, 'png1')
      fs.writeFileSync(b, 'png2')
      let called = false
      const res = runMedia(['analyze', a, b, '--dry-run'], {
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

  it('runs YouTube clip -> ffmpeg -> locked read-only agy, shifts timestamps, and cleans up temp dir', () => {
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
          return { status: 0, stdout: '', stderr: '' }
        }
        if (path.basename(bin) === 'agy') {
          // Verify locked read-only settings and schema path exist
          const si = args.indexOf('--settings')
          assert.deepEqual(JSON.parse(args[si + 1]), AGY_READ_ONLY_SETTINGS)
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

      const res = runMedia(['analyze', 'https://www.youtube.com/watch?v=hwP7WQkmECE', '--clip', '02:00-05:00'], {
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
      // Temp dir must be deleted in finally
      assert.ok(observedTmpDir && !fs.existsSync(observedTmpDir))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('cleans up temp dir even when agy fails', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-media-test-'))
    let observedTmpDir = null
    try {
      const env = { PATH: tmp, ...makeFakeTools(tmp, ['agy']) }
      const img = path.join(tmp, 'screen.png')
      fs.writeFileSync(img, 'png')
      const res = runMedia(['analyze', img], {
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
})
