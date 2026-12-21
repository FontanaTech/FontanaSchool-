import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Sin la voz de prueba del navegador: se comprueba el audio real, como en la aplicación de escritorio.
vi.hoisted(() => {
  process.env.DICTATION_DEV_TTS = 'false';
  process.env.SESSION_SECRET = 'clave-de-prueba-para-firmar-audios-0123456789';
});

// La transacción de Prisma se simula: requestPlay solo usa $queryRaw, attempt.findUnique y dictationAttemptResult.update.
const tx = {
  $queryRaw: vi.fn(async () => []),
  attempt: { findUnique: vi.fn() },
  dictationAttemptResult: { update: vi.fn() },
};
vi.mock('../config/prisma.js', () => ({ prisma: { $transaction: (fn: (db: typeof tx) => unknown) => fn(tx) } }));

import { LocalDiskStorage, setStorageForTests } from '../integrations/storage.js';
import { consumePlay, reportMissingDictationAudio, requestPlay } from '../services/office-dictation.service.js';

const folder = mkdtempSync(path.join(tmpdir(), 'fontana-reproduccion-'));
setStorageForTests(new LocalDiskStorage(folder));
writeFileSync(path.join(folder, 'dictado-presente-v1.mp3'), Buffer.from('ID3 audio de prueba'));
afterAll(() => { setStorageForTests(null); rmSync(folder, { recursive: true, force: true }); });

const attemptWith = (audioKey: string | null, playsUsed = 0) => ({
  id: 'intento-1', userId: 'asesor', status: 'IN_PROGRESS',
  dictationResult: {
    attemptId: 'intento-1', exerciseId: 'ejercicio-1', playsUsed, expectedText: 'Texto.', configSnapshot: { dictationMaxPlays: 3 },
    exercise: { id: 'ejercicio-1', key: 'dictado-x', version: 1, audioKey },
  },
});

describe('reproducción del dictado', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sin el archivo en este equipo responde NO_AUDIO y no descuenta la reproducción', async () => {
    tx.attempt.findUnique.mockResolvedValue(attemptWith('dictado-ausente-v1.mp3'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(requestPlay('asesor', 'ejercicio-1', 'intento-1')).rejects.toMatchObject({ code: 'NO_AUDIO', details: { audioKey: 'dictado-ausente-v1.mp3' } });
    expect(tx.dictationAttemptResult.update).not.toHaveBeenCalled();
    // El registro nombra el archivo exacto que falta.
    expect(log.mock.calls.flat().join(' ')).toContain('dictado-ausente-v1.mp3');
    log.mockRestore();
  });

  it('con el archivo presente entrega la URL firmada con un boleto y todavía no descuenta', async () => {
    tx.attempt.findUnique.mockResolvedValue(attemptWith('dictado-presente-v1.mp3', 1));
    const response = await requestPlay('asesor', 'ejercicio-1', 'intento-1');
    expect(response).toMatchObject({ mode: 'audio', playsRemaining: 2, playsRemainingAfter: 1 });
    expect((response as { url: string }).url).toMatch(/^\/api\/media\/dictado-presente-v1\.mp3\?exp=\d+&play=intento-1\.[A-Za-z0-9_-]+&sig=/);
    expect(tx.dictationAttemptResult.update).not.toHaveBeenCalled();
  });

  it('con las reproducciones agotadas no consulta el audio ni descuenta', async () => {
    tx.attempt.findUnique.mockResolvedValue(attemptWith('dictado-presente-v1.mp3', 3));
    await expect(requestPlay('asesor', 'ejercicio-1', 'intento-1')).rejects.toMatchObject({ code: 'PLAYS_EXHAUSTED' });
    expect(tx.dictationAttemptResult.update).not.toHaveBeenCalled();
  });
});

describe('la reproducción se descuenta cuando el audio llega al reproductor', () => {
  beforeEach(() => vi.clearAllMocks());
  const exp = Math.floor(Date.now() / 1000) + 300;
  const id = '11111111-1111-4111-8111-111111111111';
  const attempt = (playsUsed: number, status = 'IN_PROGRESS') => ({
    id, userId: 'asesor', status, dictationResult: { attemptId: id, playsUsed, configSnapshot: { dictationMaxPlays: 2 } },
  });

  it('cuenta una sola vez por boleto aunque el reproductor pida el audio por partes', async () => {
    tx.attempt.findUnique.mockResolvedValue(attempt(0));
    await consumePlay('asesor', `${id}.boleto-uno-aaaa`, exp);
    await consumePlay('asesor', `${id}.boleto-uno-aaaa`, exp);
    await Promise.all([consumePlay('asesor', `${id}.boleto-dos-bbbb`, exp), consumePlay('asesor', `${id}.boleto-dos-bbbb`, exp)]);
    expect(tx.dictationAttemptResult.update).toHaveBeenCalledTimes(2);
  });

  it('nunca pasa del máximo aunque se pidan boletos de sobra, y un boleto rechazado no queda marcado', async () => {
    tx.attempt.findUnique.mockResolvedValue(attempt(2));
    await expect(consumePlay('asesor', `${id}.boleto-tres-cccc`, exp)).rejects.toMatchObject({ code: 'PLAYS_EXHAUSTED' });
    expect(tx.dictationAttemptResult.update).not.toHaveBeenCalled();
    tx.attempt.findUnique.mockResolvedValue(attempt(1));
    await consumePlay('asesor', `${id}.boleto-tres-cccc`, exp);
    expect(tx.dictationAttemptResult.update).toHaveBeenCalledTimes(1);
  });

  it('rechaza el boleto de otro asesor o de un dictado ya enviado', async () => {
    tx.attempt.findUnique.mockResolvedValue(attempt(0));
    await expect(consumePlay('otro', `${id}.boleto-cuatro-dd`, exp)).rejects.toMatchObject({ code: 'ATTEMPT_NOT_FOUND' });
    tx.attempt.findUnique.mockResolvedValue(attempt(0, 'SUBMITTED'));
    await expect(consumePlay('asesor', `${id}.boleto-cinco-ee`, exp)).rejects.toMatchObject({ code: 'ATTEMPT_CLOSED' });
    expect(tx.dictationAttemptResult.update).not.toHaveBeenCalled();
  });
});

describe('revisión de audios al arrancar', () => {
  it('lista exactamente los audios activos que no están en este equipo (última versión de cada clave)', async () => {
    const rows = [
      { key: 'dictado-a', version: 2, status: 'ACTIVE', audioKey: 'dictado-a-v2.mp3' },
      { key: 'dictado-a', version: 1, status: 'ACTIVE', audioKey: 'dictado-presente-v1.mp3' },
      { key: 'dictado-b', version: 1, status: 'ACTIVE', audioKey: 'dictado-presente-v1.mp3' },
      { key: 'dictado-c', version: 1, status: 'ACTIVE', audioKey: null },
    ];
    const db = { dictationExercise: { findMany: vi.fn(async () => rows) } };
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await reportMissingDictationAudio(db as never)).toEqual(['dictado-a-v2.mp3', 'dictado-c (sin audio asociado)']);
    log.mockRestore();
  });
});
