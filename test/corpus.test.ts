// Regression tests on real speech: the open native recordings in corpus/.
// The other DSP tests use synthetic vowels; these run the app's word pipeline
// (resample to ANALYSIS_RATE → analyzeWord → scoreAttempt against the word's
// target) on every recording and compare with test/fixtures/corpus-golden.json.
//
// A change to the DSP or the scoring that moves any of these numbers fails here.
// If the change is intended, regenerate the table and review its diff:
//   UPDATE_CORPUS_GOLDEN=1 npx vitest run test/corpus.test.ts
// The app resamples with an OfflineAudioContext; Node uses our resampleTo.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import decode from "audio-decode";
import { analyzeWord } from "../src/dsp/analyze";
import { resampleTo } from "../src/dsp/resample";
import { ANALYSIS_RATE } from "../src/audio/recorder";
import { TARGETS, scoreAttempt } from "../src/trainers/targets";
import { YERY_EXERCISES, exerciseTarget } from "../src/trainers/exercises";
import { CALIBRATED } from "../src/trainers/exercise-targets.generated";

const ROOT = join(__dirname, "..");
const GOLDEN = join(__dirname, "fixtures/corpus-golden.json");
const UPDATE = !!process.env.UPDATE_CORPUS_GOLDEN;
const HZ = 25; // how far F1/F2 may move before it counts as a change
const POINTS = 10; // same for the 0–100 score

interface Entry { slug: string; word: string; source: string; file: string; url: string; author: string; license: string; bytes: number }
interface Measured { found: boolean; f1: number; f2: number; frames: number; score: number }

const manifest: Entry[] = JSON.parse(readFileSync(join(ROOT, "corpus/MANIFEST.json"), "utf8"));
const exercise = (slug: string) => YERY_EXERCISES.find((e) => e.id === slug);

async function measure(e: Entry): Promise<Measured> {
  const { channelData, sampleRate } = await decode(readFileSync(join(ROOT, e.file)));
  const mono = new Float32Array(channelData[0].length);
  for (const ch of channelData) for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / channelData.length;
  const { result, match } = analyzeWord(resampleTo(mono, sampleRate, ANALYSIS_RATE), ANALYSIS_RATE);
  return {
    found: match.found,
    f1: Math.round(result.f1),
    f2: Math.round(result.f2),
    frames: match.frames.length,
    score: scoreAttempt(exerciseTarget(exercise(e.slug)!), result).overall,
  };
}

describe("corpus/ files", () => {
  it("MANIFEST.json lists exactly the audio files in corpus/, with their sizes", () => {
    const onDisk = readdirSync(join(ROOT, "corpus"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .flatMap((d) => readdirSync(join(ROOT, "corpus", d.name)).map((f) => `corpus/${d.name}/${f}`))
      .sort();
    expect(manifest.map((e) => e.file).sort()).toEqual(onDisk);
    for (const e of manifest) expect(statSync(join(ROOT, e.file)).size, e.file).toBe(e.bytes);
  });

  it("every recording belongs to an exercise and is credited (CC BY / BY-SA need attribution)", () => {
    const credits = readFileSync(join(ROOT, "corpus/ATTRIBUTION.md"), "utf8");
    for (const e of manifest) {
      expect(exercise(e.slug)?.text, e.file).toBe(e.word);
      for (const field of [e.url, e.author, e.license]) expect(field, e.file).toBeTruthy();
      const section = credits.split(/^## /m).find((s) => s.includes(`(\`${e.slug}\`)`));
      expect(section, `ATTRIBUTION.md has no section for ${e.slug}`).toBeDefined();
      expect(section, e.file).toContain(e.file.split("/").pop());
    }
  });

  it("the reference audio the app plays is the Commons recording in corpus/", () => {
    for (const ex of YERY_EXERCISES.filter((x) => x.audioUrl)) {
      const played = readFileSync(join(ROOT, "public", ex.audioUrl));
      expect(played.equals(readFileSync(join(ROOT, `corpus/${ex.id}/commons.ogg`))), ex.id).toBe(true);
    }
  });
});

describe("native recordings through the word pipeline", () => {
  const measured = new Map<string, Measured>();
  beforeAll(async () => {
    for (const e of manifest) measured.set(e.file, await measure(e));
    if (UPDATE) writeFileSync(GOLDEN, JSON.stringify(Object.fromEntries(measured), null, 2) + "\n");
  }, 60_000);

  it("matches the golden table (F1/F2 within 25 Hz, score within 10 points)", () => {
    const golden: Record<string, Measured> = JSON.parse(readFileSync(GOLDEN, "utf8"));
    expect(Object.keys(golden).sort()).toEqual([...measured.keys()].sort());
    for (const [file, now] of measured) {
      const was = golden[file];
      const where = `${file}: now ${JSON.stringify(now)}, golden ${JSON.stringify(was)}`;
      expect(now.found, where).toBe(was.found);
      expect(Math.abs(now.f1 - was.f1), where).toBeLessThanOrEqual(HZ);
      expect(Math.abs(now.f2 - was.f2), where).toBeLessThanOrEqual(HZ);
      expect(Math.abs(now.score - was.score), where).toBeLessThanOrEqual(POINTS);
    }
  });

  // These targets were measured from these very recordings by `npm run calibrate`
  // (words left at the global seed or pinned in MANUAL_TARGETS are not). If one
  // stops passing its own exercise, the DSP drifted from the generated targets:
  // re-run the calibration.
  it("a word whose target was calibrated from its recording still scores excellent (>= 85) on it", () => {
    const seed = { f1: TARGETS.yery.f1.center, f2: TARGETS.yery.f2.center };
    const calibrated = YERY_EXERCISES.filter(
      (ex) => CALIBRATED[ex.id] && ex.target.f1 === CALIBRATED[ex.id].f1 && ex.target.f2 === CALIBRATED[ex.id].f2 &&
        !(ex.target.f1 === seed.f1 && ex.target.f2 === seed.f2),
    );
    expect(calibrated.map((ex) => ex.id)).toEqual(["vy", "syn", "syr", "byk", "mylo"]);
    for (const ex of calibrated) {
      const m = measured.get(`corpus/${ex.id}/commons.ogg`)!;
      expect(m.score, `${ex.id}: ${JSON.stringify(m)} vs target ${JSON.stringify(ex.target)}`).toBeGreaterThanOrEqual(85);
      expect(Math.abs(m.f2 - ex.target.f2), ex.id).toBeLessThanOrEqual(HZ);
    }
  });
});
