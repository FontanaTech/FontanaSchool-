import { randomBytes, randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { ConflictError, NotFoundError } from '../domain/errors.js';
import { OFFICE_IMAGES, SPELLING_LESSONS } from '../domain/office-content.js';
import type { OfficeConfigSnapshot } from '../domain/office.js';
import {
  evaluateDictation, prioritize, type DetectedError, type DictationEvaluation, type SpellingRuleInput,
} from '../domain/spelling/engine.js';
import { templateRecommendation, type Recommendation } from '../domain/spelling/recommendations.js';
import { requestRecommendation, RECOMMENDATION_PROMPT_VERSION, type OllamaOptions } from '../integrations/ollama.js';
import { activeConfig, officeActivities } from '../repositories/office.repository.js';
import { lockActivityProgress } from '../repositories/progress.repository.js';
import { startAttemptTx, submitAttemptTx } from './attempt.service.js';
import { signedUrl } from './media.service.js';
import { getStorage } from '../integrations/storage.js';
import { snapshotOf } from './office-config.service.js';
import { loadSnapshot } from './progress.service.js';

type Tx = Prisma.TransactionClient;

// Reglas vigentes: la última versión ACTIVE de cada clave.
export async function activeRules(db: Tx | typeof prisma = prisma): Promise<{ rules: SpellingRuleInput[]; version: number }> {
  const rows = await db.spellingRule.findMany({ where: { status: 'ACTIVE' }, orderBy: [{ key: 'asc' }, { version: 'desc' }] });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.key)) latest.set(row.key, row);
  const chosen = [...latest.values()];
  return {
    version: chosen.reduce((max, row) => Math.max(max, row.version), 0),
    rules: chosen.map((row) => ({
      key: row.key, category: row.category, severity: row.severity, weight: Number(row.weight),
      pairs: row.pairs as unknown as [string, string][], explanation: row.explanation,
      examples: row.examples as unknown as { incorrect: string; correct: string }[],
    })),
  };
}

async function dictationActivityId(tx: Tx | typeof prisma): Promise<string> {
  const activity = (await officeActivities(tx))?.bySection.ortografia;
  if (!activity || activity.status !== 'ACTIVE') throw new ConflictError('El dictado no está disponible.', 'DICTATION_UNAVAILABLE');
  return activity.id;
}

// Un ejercicio se puede usar si está ACTIVE y tiene audio (o, solo en desarrollo, la voz de prueba).
export const isPlayable = (exercise: { status: string; audioKey: string | null }): boolean =>
  exercise.status === 'ACTIVE' && (Boolean(exercise.audioKey) || env.DICTATION_DEV_TTS);

// El audio del ejercicio está en ESTE equipo. La base puede apuntar a un archivo que la instalación no trae: el
// 2026-11-11 se borraron del repositorio dos audios que la base seguía usando y, en los equipos que se actualizaron,
// el dictado respondía «Este ejercicio todavía no tiene audio autorizado».
export async function audioAvailableHere(exercise: { audioKey: string | null }): Promise<boolean> {
  return Boolean(exercise.audioKey) && await getStorage().exists(exercise.audioKey!);
}

// Deja en el registro del servidor (Ctrl + Shift + L en escritorio) el archivo exacto que falta, para saber qué
// audio no trae este equipo sin tener que adivinarlo.
function logMissingAudio(exercise: { key: string; version: number; audioKey: string | null }, context: string): void {
  console.error(JSON.stringify({
    event: 'dictation_audio_missing', context, exercise: exercise.key, version: exercise.version, audioKey: exercise.audioKey,
  }));
}

// Al arrancar: lista los dictados activos cuyo audio no está en este equipo. No cambia nada; solo informa.
export async function reportMissingDictationAudio(db: Tx | typeof prisma = prisma): Promise<string[]> {
  const rows = await db.dictationExercise.findMany({ where: { status: 'ACTIVE' }, orderBy: [{ key: 'asc' }, { version: 'desc' }] });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.key)) latest.set(row.key, row);
  const missing: string[] = [];
  for (const row of latest.values()) {
    if (await audioAvailableHere(row)) continue;
    missing.push(row.audioKey ?? `${row.key} (sin audio asociado)`);
    logMissingAudio(row, 'startup');
  }
  return missing;
}

// Se puede presentar en este equipo: activo y con su audio aquí (o, solo en desarrollo, la voz de prueba).
async function playableHere(exercise: { status: string; audioKey: string | null }): Promise<boolean> {
  return isPlayable(exercise) && (env.DICTATION_DEV_TTS || await audioAvailableHere(exercise));
}

async function latestExercises(db: Tx | typeof prisma) {
  const rows = await db.dictationExercise.findMany({ where: { status: 'ACTIVE' }, orderBy: [{ key: 'asc' }, { version: 'desc' }] });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.key)) latest.set(row.key, row);
  const checked = await Promise.all([...latest.values()].map(async (row) => ((await playableHere(row)) ? row : null)));
  return checked.filter((row): row is NonNullable<typeof row> => row !== null);
}

// Uno que el asesor no haya hecho (al azar) o, si ya hizo todos, el que hizo hace más tiempo.
function pickExercise<T extends { key: string }>(candidates: T[], used: { exercise: { key: string } }[]): T | null {
  if (candidates.length === 0) return null;
  const lastUse = new Map<string, number>();
  used.forEach((row, index) => lastUse.set(row.exercise.key, index));
  const unused = candidates.filter((item) => !lastUse.has(item.key));
  return unused.length ? unused[randomInt(unused.length)]! : [...candidates].sort((a, b) => lastUse.get(a.key)! - lastUse.get(b.key)!)[0]!;
}

// Ejercicio para el asesor: el de su intento abierto o el menos usado. Si quien llama ya conoce la actividad del
// dictado (el estado del módulo), se ahorra esa consulta.
export async function nextExercise(userId: string, db: Tx | typeof prisma = prisma, knownActivityId?: string) {
  const activityId = knownActivityId ?? await dictationActivityId(db);
  // Tres lecturas independientes a la vez: cada viaje a la base cuesta lo mismo.
  const [open, candidates, used] = await Promise.all([
    db.dictationAttemptResult.findFirst({
      where: { attempt: { userId, status: 'IN_PROGRESS', evaluation: { activityId } } }, include: { exercise: true },
    }),
    latestExercises(db),
    db.dictationAttemptResult.findMany({ where: { attempt: { userId } }, select: { exercise: { select: { key: true } } }, orderBy: { startedAt: 'asc' } }),
  ]);
  if (open) {
    // Intento abierto con un ejercicio cuyo audio no está en este equipo: si todavía no lo escuchó, se cambia por uno
    // que sí suene (el intento y su cupo no cambian). Condicionado: nunca pisa una reproducción ni otro cambio.
    if (open.playsUsed === 0 && !env.DICTATION_DEV_TTS && !(await audioAvailableHere(open.exercise))) {
      const replacement = pickExercise(candidates, used);
      if (replacement) {
        const swapped = await db.dictationAttemptResult.updateMany({
          where: { attemptId: open.attemptId, exerciseId: open.exerciseId, playsUsed: 0 },
          data: { exerciseId: replacement.id, exerciseVersion: replacement.version, expectedText: replacement.expectedText },
        });
        if (swapped.count) return { exercise: replacement, attemptId: open.attemptId };
        const current = await db.dictationAttemptResult.findUnique({ where: { attemptId: open.attemptId }, include: { exercise: true } });
        if (current) return { exercise: current.exercise, attemptId: open.attemptId };
      }
    }
    return { exercise: open.exercise, attemptId: open.attemptId };
  }
  const exercise = pickExercise(candidates, used);
  return exercise ? { exercise, attemptId: null } : null;
}

export async function describeNext(userId: string, knownActivityId?: string) {
  const next = await nextExercise(userId, prisma, knownActivityId);
  if (!next) return null;
  const { exercise } = next;
  return {
    id: exercise.id, title: exercise.title, difficulty: exercise.difficulty, attemptId: next.attemptId,
    // Se muestra «Reproducir» solo si el archivo está en ESTE equipo, no basta con que la base tenga la clave.
    hasAudio: await audioAvailableHere(exercise), devTts: !exercise.audioKey && env.DICTATION_DEV_TTS,
    audioDurationSeconds: exercise.audioDurationSeconds,
  };
}

// Las lecciones de ortografía se entregan por /content/ortografia (con imágenes firmadas).
export async function lessons() {
  return SPELLING_LESSONS.map((lesson) => ({ ...lesson, image: OFFICE_IMAGES[lesson.image] ?? null }));
}

// POST attempts: crea (o reanuda) el intento y deja listo el contador de reproducciones.
export async function startDictation(userId: string, exerciseId: string, now = new Date()) {
  return prisma.$transaction(async (tx) => {
    const activityId = await dictationActivityId(tx);
    await tx.userActivityProgress.upsert({ where: { userId_activityId: { userId, activityId } }, create: { userId, activityId, status: 'AVAILABLE' }, update: {} });
    await lockActivityProgress(tx, userId, activityId);
    const exercise = await tx.dictationExercise.findUnique({ where: { id: exerciseId } });
    // Nunca se abre un dictado que este equipo no puede reproducir.
    if (!exercise || !(await playableHere(exercise))) throw new NotFoundError('El ejercicio no está disponible.', 'DICTATION_NOT_FOUND');
    const { attempt, resumed } = await startAttemptTx(tx, userId, activityId, { now });
    const config = snapshotOf(await activeConfig(tx));
    let result = resumed ? await tx.dictationAttemptResult.findUnique({ where: { attemptId: attempt.id } }) : null;
    if (!result) {
      result = await tx.dictationAttemptResult.create({
        data: {
          attemptId: attempt.id, exerciseId: exercise.id, exerciseVersion: exercise.version, expectedText: exercise.expectedText,
          configSnapshot: config as unknown as Prisma.InputJsonValue,
        },
      });
    }
    const snapshot = result.configSnapshot as unknown as OfficeConfigSnapshot;
    return {
      attemptId: attempt.id, number: attempt.number, resumed, exerciseId: result.exerciseId,
      playsAllowed: snapshot.dictationMaxPlays, playsUsed: result.playsUsed, playsRemaining: Math.max(0, snapshot.dictationMaxPlays - result.playsUsed),
    };
  }, { timeout: 30_000 });
}

async function ownResult(tx: Tx, userId: string, exerciseId: string, attemptId: string) {
  await tx.$queryRaw`SELECT id FROM induccion.intentos WHERE id = ${attemptId}::uuid FOR UPDATE`;
  const attempt = await tx.attempt.findUnique({ where: { id: attemptId }, include: { dictationResult: { include: { exercise: true } } } });
  if (!attempt || attempt.userId !== userId || !attempt.dictationResult || attempt.dictationResult.exerciseId !== exerciseId) {
    throw new NotFoundError('Intento no encontrado.', 'ATTEMPT_NOT_FOUND');
  }
  return { attempt, result: attempt.dictationResult };
}

// Metadatos: nunca incluyen el texto esperado ni el audio.
export async function getMetadata(userId: string, exerciseId: string, attemptId: string) {
  const { attempt, result } = await prisma.$transaction((tx) => ownResult(tx, userId, exerciseId, attemptId));
  const snapshot = result.configSnapshot as unknown as OfficeConfigSnapshot;
  return {
    exerciseId, attemptId, title: result.exercise.title, status: attempt.status,
    hasAudio: await audioAvailableHere(result.exercise), devTts: !result.exercise.audioKey && env.DICTATION_DEV_TTS,
    audioDurationSeconds: result.exercise.audioDurationSeconds,
    playsAllowed: snapshot.dictationMaxPlays, playsUsed: result.playsUsed, playsRemaining: Math.max(0, snapshot.dictationMaxPlays - result.playsUsed),
  };
}

// Cada solicitud de reproducción se cuenta en el servidor y entrega una URL firmada de corta duración.
export async function requestPlay(userId: string, exerciseId: string, attemptId: string, now = new Date()) {
  return prisma.$transaction(async (tx) => {
    const { attempt, result } = await ownResult(tx, userId, exerciseId, attemptId);
    if (attempt.status !== 'IN_PROGRESS') throw new ConflictError('El dictado ya terminó.', 'ATTEMPT_CLOSED');
    const snapshot = result.configSnapshot as unknown as OfficeConfigSnapshot;
    if (result.playsUsed >= snapshot.dictationMaxPlays) {
      throw new ConflictError('Ya usaste todas las reproducciones del dictado.', 'PLAYS_EXHAUSTED', { playsAllowed: snapshot.dictationMaxPlays });
    }
    // Primero se comprueba el audio: una reproducción que no puede sonar nunca se descuenta.
    // La base puede conservar la clave aunque el archivo local se haya perdido.
    const audioKey = result.exercise.audioKey;
    const audioAvailable = await audioAvailableHere(result.exercise);
    if (!audioAvailable && !env.DICTATION_DEV_TTS) {
      logMissingAudio(result.exercise, 'play');
      throw new ConflictError(
        'El audio de este dictado no está en este equipo. Actualiza la aplicación y vuelve a intentarlo; tu intento y tus reproducciones se conservan.',
        'NO_AUDIO', { audioKey },
      );
    }
    if (audioAvailable) {
      // No se descuenta todavía: se entrega un boleto firmado y la reproducción se cuenta cuando el reproductor
      // del equipo descarga el audio (consumePlay). Si el audio no llega a sonar (error de red, del reproductor o
      // del equipo), el asesor no pierde la reproducción.
      const remaining = Math.max(0, snapshot.dictationMaxPlays - result.playsUsed);
      const play = `${attemptId}.${randomBytes(12).toString('base64url')}`;
      return { mode: 'audio' as const, playsRemaining: remaining, playsRemainingAfter: Math.max(0, remaining - 1), ...signedUrl(audioKey!, userId, now, undefined, play) };
    }
    // Solo desarrollo y pruebas: la voz del navegador lee el texto. La interfaz lo marca como audio de prueba.
    const updated = await tx.dictationAttemptResult.update({ where: { attemptId }, data: { playsUsed: { increment: 1 } } });
    const remaining = Math.max(0, snapshot.dictationMaxPlays - updated.playsUsed);
    return { mode: 'tts' as const, playsRemaining: remaining, text: result.expectedText };
  });
}

// Boletos de reproducción ya contados en este servidor (cada equipo tiene el suyo). Se guardan hasta que vence su URL.
const countedPlays = new Map<string, number>();

// Cuenta la reproducción del boleto la primera vez que el reproductor pide el audio. Las peticiones siguientes del
// mismo boleto (el reproductor descarga por partes o al reanudar tras una pausa) no vuelven a contar. El tope se
// revisa dentro de una transacción con el intento bloqueado: nunca se pasa del máximo aunque haya boletos de sobra.
export async function consumePlay(userId: string, play: string, expiresAt: number, now = new Date()): Promise<void> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  for (const [ticket, exp] of countedPlays) if (exp < nowSeconds) countedPlays.delete(ticket);
  if (countedPlays.has(play)) return;
  // Se marca antes de esperar a la base: dos peticiones simultáneas del mismo boleto no cuentan dos veces.
  countedPlays.set(play, expiresAt);
  const attemptId = play.split('.')[0]!;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM induccion.intentos WHERE id = ${attemptId}::uuid FOR UPDATE`;
      const attempt = await tx.attempt.findUnique({ where: { id: attemptId }, include: { dictationResult: true } });
      const result = attempt?.dictationResult;
      if (!attempt || attempt.userId !== userId || !result) throw new NotFoundError('Intento no encontrado.', 'ATTEMPT_NOT_FOUND');
      if (attempt.status !== 'IN_PROGRESS') throw new ConflictError('El dictado ya terminó.', 'ATTEMPT_CLOSED');
      const snapshot = result.configSnapshot as unknown as OfficeConfigSnapshot;
      if (result.playsUsed >= snapshot.dictationMaxPlays) {
        throw new ConflictError('Ya usaste todas las reproducciones del dictado.', 'PLAYS_EXHAUSTED', { playsAllowed: snapshot.dictationMaxPlays });
      }
      await tx.dictationAttemptResult.update({ where: { attemptId }, data: { playsUsed: { increment: 1 } } });
    });
  } catch (error) {
    countedPlays.delete(play);
    throw error;
  }
}

export function toOllamaInput(evaluation: DictationEvaluation, minScore: number, rules: SpellingRuleInput[]) {
  const categories: Record<string, number> = {};
  for (const error of evaluation.errors) {
    const key = error.category ?? error.type;
    categories[key] = (categories[key] ?? 0) + 1;
  }
  const top = prioritize(evaluation.errors).slice(0, 3);
  // Solo categorías y errores prioritarios con su explicación; nunca el texto completo.
  return {
    score: evaluation.score, minScore, passed: evaluation.passed, criticalCount: evaluation.criticalCount, categories,
    topErrors: top.map((error) => ({ type: error.type, expected: error.expected, written: error.written, explanation: error.explanation })),
    examples: rules.filter((rule) => top.some((error) => error.ruleKey === rule.key)).flatMap((rule) => rule.examples ?? []).slice(0, 3),
  };
}

// Después del commit: Ollama redacta; si falla, plantilla determinística. La nota ya está guardada.
export async function buildRecommendation(
  evaluation: DictationEvaluation, minScore: number, rules: SpellingRuleInput[], options: OllamaOptions = {},
): Promise<{ recommendation: Recommendation; source: 'OLLAMA' | 'TEMPLATE'; promptVersion: string | null }> {
  const fromOllama = await requestRecommendation(toOllamaInput(evaluation, minScore, rules), options).catch(() => null);
  if (fromOllama) return { recommendation: fromOllama, source: 'OLLAMA', promptVersion: RECOMMENDATION_PROMPT_VERSION };
  return { recommendation: templateRecommendation(evaluation, minScore), source: 'TEMPLATE', promptVersion: null };
}

export type DictationOutcome = {
  attemptNumber: number; score: number; passed: boolean; minScore: number; criticalCount: number; wordMatchPercent: number;
  expectedText: string; typedText: string;
  corrections: { priority: DetectedError[]; rest: DetectedError[] };
  recommendation: Recommendation; recommendationSource: 'OLLAMA' | 'TEMPLATE'; attemptsRemaining: number | null;
};

export async function submitDictation(
  userId: string, exerciseId: string, input: { attemptId: string; typedText: string }, options: OllamaOptions & { now?: Date } = {},
): Promise<DictationOutcome> {
  const now = options.now ?? new Date();
  const { rules, version } = await activeRules();
  const closed = await prisma.$transaction(async (tx) => {
    const { attempt, result } = await ownResult(tx, userId, exerciseId, input.attemptId);
    if (attempt.status !== 'IN_PROGRESS') throw new ConflictError('El dictado ya fue enviado.', 'ATTEMPT_CLOSED');
    const snapshot = result.configSnapshot as unknown as OfficeConfigSnapshot;
    // La nota sale del sistema experto con los umbrales del snapshot del intento.
    const evaluation = evaluateDictation(result.expectedText, input.typedText, rules, { minScore: snapshot.dictationMinScore });
    await tx.dictationAttemptResult.update({
      where: { attemptId: attempt.id },
      data: {
        typedText: input.typedText, typedNormalized: evaluation.typedNormalized, score: new Prisma.Decimal(evaluation.score),
        wordMatchPercent: new Prisma.Decimal(evaluation.wordMatchPercent), detectedErrors: evaluation.errors as unknown as Prisma.InputJsonValue,
        criticalCount: evaluation.criticalCount, passed: evaluation.passed, rulesVersion: version, completedAt: now,
      },
    });
    // El dictado pesa menos en el módulo: presentarlo completa la sección (el intento queda aprobado para el
    // avance y el sello). La calidad real queda en resultados_dictado (passed, nota y errores críticos) como
    // alerta, para el sistema experto que se configurará al terminar todos los módulos.
    await submitAttemptTx(tx, userId, attempt.id, { score: evaluation.score, passed: true, now });
    return { evaluation, snapshot, number: attempt.number, expectedText: result.expectedText };
  });

  const built = await buildRecommendation(closed.evaluation, closed.snapshot.dictationMinScore, rules, options);
  await prisma.dictationAttemptResult.update({
    where: { attemptId: input.attemptId },
    data: {
      recommendation: built.recommendation as unknown as Prisma.InputJsonValue, recommendationSource: built.source,
      recommendationPromptVersion: built.promptVersion,
    },
  });

  const snapshot = await loadSnapshot(prisma, userId, now);
  const activityId = (await officeActivities())?.bySection.ortografia?.id;
  const availability = activityId ? snapshot.availability.get(activityId) : undefined;
  const ordered = prioritize(closed.evaluation.errors);
  return {
    attemptNumber: closed.number, score: closed.evaluation.score, passed: closed.evaluation.passed, minScore: closed.snapshot.dictationMinScore,
    criticalCount: closed.evaluation.criticalCount, wordMatchPercent: closed.evaluation.wordMatchPercent,
    expectedText: closed.expectedText, typedText: input.typedText,
    corrections: { priority: ordered.slice(0, 3), rest: ordered.slice(3) },
    recommendation: built.recommendation, recommendationSource: built.source, attemptsRemaining: availability?.remaining ?? null,
  };
}
