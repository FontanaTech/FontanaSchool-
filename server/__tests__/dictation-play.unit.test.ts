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
import { reportMissingDictationAudio, requestPlay } from '../services/office-dictation.service.js';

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

  it('con el archivo presente descuenta una reproducción y entrega la URL firmada', async () => {
    tx.attempt.findUnique.mockResolvedValue(attemptWith('dictado-presente-v1.mp3', 1));
    tx.dictationAttemptResult.update.mockResolvedValue({ playsUsed: 2 });
    const response = await requestPlay('asesor', 'ejercicio-1', 'intento-1');
    expect(response).toMatchObject({ mode: 'audio', playsRemaining: 1 });
    expect((response as { url: string }).url).toMatch(/^\/api\/media\/dictado-presente-v1\.mp3\?exp=\d+&sig=/);
    expect(tx.dictationAttemptResult.update).toHaveBeenCalledTimes(1);
  });

  it('con las reproducciones agotadas no consulta el audio ni descuenta', async () => {
    tx.attempt.findUnique.mockResolvedValue(attemptWith('dictado-presente-v1.mp3', 3));
    await expect(requestPlay('asesor', 'ejercicio-1', 'intento-1')).rejects.toMatchObject({ code: 'PLAYS_EXHAUSTED' });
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
