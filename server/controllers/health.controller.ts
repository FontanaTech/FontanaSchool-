import type { Request, Response } from 'express';
import { checkConnection } from '../config/prisma.js';
import { reportMissingDictationAudio } from '../services/office-dictation.service.js';

// Revisión de audios del dictado: se repite como mucho cada 60 s (el arranque de escritorio consulta /health seguido).
let audioCheck: { at: number; missing: string[] } | null = null;
async function dictationAudio(): Promise<{ ok: boolean; missing: string[] } | null> {
  try {
    if (!audioCheck || Date.now() - audioCheck.at > 60_000) audioCheck = { at: Date.now(), missing: await reportMissingDictationAudio() };
    return { ok: audioCheck.missing.length === 0, missing: audioCheck.missing };
  } catch { return null; }
}

// GET /api/health: servidor, base de datos y, si la base responde, los audios del dictado presentes en ESTE equipo.
// Sirve para revisar cualquier PC: http://localhost:3087/api/health con la aplicación abierta.
export async function getHealth(request: Request, response: Response): Promise<void> {
  try {
    await checkConnection();
    response.status(200).json({ status: 'ok', database: 'connected', dictationAudio: await dictationAudio() });
  } catch (error) {
    console.error(JSON.stringify({ event: 'health_failed', requestId: request.requestId, error: error instanceof Error ? error.message : String(error) }));
    response.status(503).json({ status: 'error', code: 'SERVICE_UNAVAILABLE', message: 'El servicio no está disponible temporalmente.', details: {}, requestId: request.requestId });
  }
}
