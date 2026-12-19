import { Injectable } from '@nestjs/common';
import { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { AudioStreamInfo, VideoInterfaces } from 'src/types.js';
import {
  HLS_BACKPRESSURE_PAUSE_SEGMENTS,
  HLS_BACKPRESSURE_RESUME_SEGMENTS,
  HLS_CLEANUP_INTERVAL_MS,
  HLS_CRF,
  HLS_INACTIVITY_TIMEOUT_MS,
  HLS_LEASE_DURATION_MS,
  HLS_SEGMENT_DURATION,
  HLS_SEGMENT_FILENAME_REGEX,
  HLS_VARIANTS,
} from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { AacProfile, DatabaseLock, ImmichWorker, JobName, QueueName, TranscodeTarget } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isVideoStreamSessionPkConstraint } from 'src/utils/database.js';
import { BaseConfig } from 'src/utils/media.js';
import { copyVideoArgs, sharedAudioArgs, videoSeek, type PlaybackPlan } from 'src/utils/hls-playback.js';

type Session = {
  playback?: PlaybackPlan;
  renditions?: Map<number, Session>;
  parent?: Session;
  audioProbe: Promise<AudioStreamInfo | null> | null;
  assetId: string;
  expiresAt: Date;
  id: string;
  lastActivityTime: Date;
  lastClientRequestedSegment: number | null;
  lastCompletedSegment: number | null;
  ownerId: string;
  paused: boolean;
  process: ChildProcess | null;
  starting: boolean;
  startGeneration: number;
  startSegment: number | null;
  variantIndex: number | null;
};

@Injectable()
export class TranscodingService extends BaseService {
  private sessions = new Map<string, Session>();
  private videoInterfaces: VideoInterfaces = { dri: [], mali: false };
  private cleanupInterval: NodeJS.Timeout | null = null;

  @OnEvent({ name: 'AppBootstrap', workers: [ImmichWorker.Microservices] })
  async onBootstrap() {
    const [videoInterfaces] = await Promise.all([this.storageCore.getVideoInterfaces(), this.removeExpiredSessions()]);
    this.videoInterfaces = videoInterfaces;
  }

  @OnEvent({ name: 'AppShutdown', workers: [ImmichWorker.Microservices] })
  onShutdown() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    return Promise.all(this.sessions.values().map(({ id }) => this.onSessionEnd({ sessionId: id })));
  }

  @OnJob({ name: JobName.HlsSessionCleanup, queue: QueueName.BackgroundTask })
  onHlsSessionCleanup() {
    return this.removeExpiredSessions();
  }

  @OnEvent({ name: 'HlsSessionRequest', server: true, workers: [ImmichWorker.Microservices] })
  async onSessionRequest({ assetId, sessionId, ownerId, playback }: ArgOf<'HlsSessionRequest'>) {
    try {
      const expiresAt = new Date(Date.now() + HLS_LEASE_DURATION_MS);
      await this.videoStreamRepository.createSession({ id: sessionId, assetId, expiresAt });
      this.sessions.set(sessionId, {
        audioProbe: null,
        playback,
        assetId,
        expiresAt,
        id: sessionId,
        lastActivityTime: new Date(),
        lastClientRequestedSegment: null,
        lastCompletedSegment: null,
        ownerId,
        paused: false,
        process: null,
        starting: false,
        startGeneration: 0,
        startSegment: null,
        variantIndex: null,
      });
      this.cleanupInterval ??= setInterval(() => void this.removeInactiveSessions(), HLS_CLEANUP_INTERVAL_MS);
      this.websocketRepository.serverSend('HlsSessionResult', { sessionId });
    } catch (error) {
      // If insertion failed due to a PK constraint, another worker has already created a session for this ID.
      if (!isVideoStreamSessionPkConstraint(error)) {
        this.logger.error(`Failed to create HLS session ${sessionId}: ${error}`);
        this.websocketRepository.serverSend('HlsSessionResult', { sessionId, error: 'Failed to create HLS session' });
      }
    }
  }

  @OnEvent({ name: 'HlsPlaybackPlanRequest', server: true, workers: [ImmichWorker.Microservices] })
  onPlaybackPlanRequest({ sessionId }: ArgOf<'HlsPlaybackPlanRequest'>) {
    const session = this.sessions.get(sessionId);
    if (session)
      this.websocketRepository.serverSend('HlsPlaybackPlanResult', { sessionId, playback: session.playback });
  }

  @OnEvent({ name: 'HlsSessionEnd', server: true, workers: [ImmichWorker.Microservices] })
  async onSessionEnd({ sessionId }: ArgOf<'HlsSessionEnd'>) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.sessions.delete(sessionId);
    if (this.cleanupInterval && this.sessions.size === 0) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    this.stopTranscode(session);
    for (const rendition of session.renditions?.values() ?? []) this.stopTranscode(rendition);
    await this.removeSessionDir(session);
    await this.videoStreamRepository.deleteSession(sessionId);
  }

  @OnEvent({ name: 'HlsHeartbeat', server: true, workers: [ImmichWorker.Microservices] })
  async onHeartbeat({ sessionId, variantIndex, segmentIndex }: ArgOf<'HlsHeartbeat'>) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    session.lastActivityTime = new Date();

    const rendition = session.playback
      ? variantIndex === undefined
        ? undefined
        : session.renditions?.get(variantIndex)
      : session;
    if (rendition) {
      rendition.lastActivityTime = new Date();
      if (segmentIndex !== undefined) {
        rendition.lastClientRequestedSegment = segmentIndex;
        this.applyBackpressure(rendition);
      }
    }

    const remaining = session.expiresAt.getTime() - Date.now();
    // eslint-disable-next-line unicorn/prefer-early-return
    if (remaining < HLS_LEASE_DURATION_MS / 2) {
      session.expiresAt = new Date(Date.now() + HLS_LEASE_DURATION_MS);
      await this.videoStreamRepository.extendSession(sessionId, session.expiresAt);
    }
  }

  @OnEvent({ name: 'HlsSegmentRequest', server: true, workers: [ImmichWorker.Microservices] })
  async onSegmentRequest({ sessionId, variantIndex, segmentIndex }: ArgOf<'HlsSegmentRequest'>) {
    let session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    if (session.playback) {
      if (variantIndex === HLS_VARIANTS.length + 1 && !session.playback.audio) return;
      // Like Memories, each requested quality owns its producer. A cold ABR
      // transition must not kill the producer serving another in-flight level.
      const parent = session;
      parent.renditions ??= new Map();
      let rendition = parent.renditions.get(variantIndex);
      if (!rendition) {
        rendition = {
          ...parent,
          parent,
          renditions: undefined,
          process: null,
          starting: false,
          startGeneration: 0,
          startSegment: null,
          variantIndex,
          lastCompletedSegment: null,
          lastClientRequestedSegment: null,
          paused: false,
        };
        parent.renditions.set(variantIndex, rendition);
      }
      session = rendition;
      session.lastActivityTime = new Date();
    }

    session.variantIndex ??= variantIndex;
    session.startSegment ??= segmentIndex;
    const curSegment = session.lastCompletedSegment === null ? session.startSegment : session.lastCompletedSegment + 1;
    const isNeedsRestart =
      session.variantIndex !== variantIndex || segmentIndex < session.startSegment || segmentIndex > curSegment + 1;
    if (isNeedsRestart) {
      this.stopTranscode(session);
      session.variantIndex = variantIndex;
      session.startSegment = segmentIndex;
    } else if (session.process) {
      this.resumeTranscode(session);
      return;
    } else if (session.starting) {
      this.logger.debug(`Session ${sessionId} is already starting a transcode, skipping duplicate start request`);
      return;
    }

    const generation = ++session.startGeneration;
    session.starting = true;
    try {
      const process = await this.startTranscode(session, variantIndex, segmentIndex, generation);
      if (process) {
        if (this.isCurrentStart(session, generation)) {
          session.process = process;
        } else {
          // A session can close or switch during the promise continuation.
          process.kill('SIGKILL');
        }
      }
    } finally {
      // A superseded start must not unlock another start still awaiting metadata.
      if (this.isCurrentStart(session, generation)) {
        session.starting = false;
      }
    }
  }

  private isCurrentStart(session: Session, generation: number) {
    return (
      this.sessions.get(session.id) === (session.parent ?? session) &&
      (!session.parent || session.parent.renditions?.get(session.variantIndex!) === session) &&
      session.startGeneration === generation
    );
  }

  private applyBackpressure(session: Session) {
    // Pacing leaves asynchronous RKMPP operations running. SIGSTOP can lose an
    // in-flight frame. Legacy clients keep their existing production policy.
    if (session.playback) return;
    if (session.lastCompletedSegment === null || session.lastClientRequestedSegment === null) {
      return;
    }
    const lead = session.lastCompletedSegment - session.lastClientRequestedSegment;
    this.logger.debug(`Session ${session.id} lead is ${lead} segments`);
    if (!session.paused && lead > HLS_BACKPRESSURE_PAUSE_SEGMENTS) {
      this.pauseTranscode(session);
    } else if (session.paused && lead < HLS_BACKPRESSURE_RESUME_SEGMENTS) {
      this.resumeTranscode(session);
    }
  }

  private async startTranscode(session: Session, variantIndex: number, startSegment: number, generation: number) {
    const { ffmpeg } = await this.getConfig({ withCache: true });
    if (!this.isCurrentStart(session, generation)) {
      return;
    }

    const asset = await this.videoStreamRepository.getForTranscoding(session.assetId);
    if (
      !this.isCurrentStart(session, generation) ||
      session.variantIndex !== variantIndex ||
      session.startSegment !== startSegment
    ) {
      return;
    }
    if (!asset) {
      this.logger.error(`Asset ${session.assetId} not found for HLS transcoding`);
      return;
    }

    const variant = HLS_VARIANTS[variantIndex];
    const plan = session.playback;
    const isOriginal = !!plan?.original && variantIndex === HLS_VARIANTS.length;
    const isAudio = !!plan?.audio && variantIndex === HLS_VARIANTS.length + 1;
    if ((!variant && !isOriginal && !isAudio) || (plan && variant && plan.bitrates[variantIndex] === undefined)) {
      this.logger.error(`Variant ${variantIndex} out of range for asset ${session.assetId}`);
      await this.failSession(session, `Invalid variant index ${variantIndex}`);
      return;
    }

    const audio = plan ? asset.audioStream : await this.getSessionAudio(session, asset.audioStream, asset.originalPath);
    if (!this.isCurrentStart(session, generation)) {
      return;
    }

    const variantDir = StorageCore.getHlsVariantFolder({
      ownerId: session.ownerId,
      sessionId: session.id,
      variantIndex,
    });
    this.storageRepository.mkdirSync(variantDir);

    if (isOriginal || isAudio) {
      const args = isOriginal
        ? copyVideoArgs(asset.originalPath, asset.videoStream, plan!.segments!, startSegment, variantDir, join)
        : sharedAudioArgs(asset.originalPath, asset.audioStream!, plan!.duration, startSegment, variantDir, join);
      const process = this.processRepository.spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      this.attachProcessHandlers(process, session, variantIndex);
      return process;
    }

    // Encoder runs at fps = packetCount × timeBase / (totalDuration × timeBaseNum) with
    // gop = ceil(SEGMENT_DURATION × fps). To start segment K's content at
    // exactly cfr slot K × gop, seek to the midpoint between slots K×gop−1 and
    // K×gop. accurate_seek's "discard < target" then keeps the source frame
    // that quantizes to slot K×gop and discards the one quantizing to K×gop−1.
    const { timeBase, timeBaseNum } = asset.videoStream;
    const fps = (asset.packets.packetCount * timeBase) / (asset.packets.totalDuration * timeBaseNum);
    const gop = plan?.segments
      ? Math.ceil(plan.duration * fps) + Math.ceil(fps)
      : Math.ceil(HLS_SEGMENT_DURATION * fps);
    const seekTick = Math.ceil((((startSegment * gop - 0.5) / fps) * timeBase) / timeBaseNum);
    const seekSeconds = plan?.segments ? videoSeek(plan.segments, startSegment, false) :
      startSegment > 0 ? (seekTick * timeBaseNum) / timeBase : 0;

    let config;
    try {
      config = BaseConfig.create(
        {
          ...ffmpeg,
          targetVideoCodec: variant.codec,
          targetResolution: String(Math.min(variant.resolution, asset.videoStream.width, asset.videoStream.height)),
          maxBitrate: `${Math.round((plan?.bitrates[variantIndex] ?? variant.bitrate) / 1000)}k`,
          gopSize: gop,
          crf: HLS_CRF[variant.codec],
        },
        this.videoInterfaces,
        { strictGop: true, lowLatency: true },
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create transcode config for variant ${variantIndex} asset ${session.assetId}: ${error?.message ?? error}`,
      );
      await this.failSession(session, `Failed to start transcode: ${error?.message ?? 'unknown error'}`);
      return;
    }
    const args = config.getHlsCommand(
      {
        initFilename: 'init.mp4',
        inputPath: asset.originalPath,
        packetCount: asset.packets.packetCount,
        playlistFilename: join(variantDir, 'playlist.m3u8'),
        seekSeconds,
        segmentDuration: HLS_SEGMENT_DURATION,
        segmentFilename: join(variantDir, 'seg_%d.m4s'),
        startSegment,
        target: TranscodeTarget.All,
        timeBase,
        timeBaseNum,
        totalDuration: asset.packets.totalDuration,
        ...(plan
          ? {
              playback: {
                starts: plan.segments?.map((s) => s.start),
                start: plan.segments?.[startSegment]?.start ?? (startSegment * gop) / fps,
                duration: plan.duration,
              },
            }
          : {}),
      },
      asset.videoStream,
      plan ? undefined : (audio ?? undefined),
    );
    this.logger.log(
      `Starting HLS ${plan ? 'paced video' : 'transcode'} variant ${variantIndex} for session ${session.id}`,
    );
    const process = this.processRepository.spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.attachProcessHandlers(process, session, variantIndex);
    return process;
  }

  private async getSessionAudio(session: Session, audio: AudioStreamInfo | null | undefined, originalPath: string) {
    if (
      !audio ||
      audio.codecName !== 'aac' ||
      audio.profile !== AacProfile.Lc ||
      !(audio.bitrate > 0 && audio.bitrate <= 256_000)
    ) {
      return audio;
    }

    // The stored audio metadata predates channel/sample-rate fields. Probe only
    // copy candidates, once per session, without changing the database schema.
    session.audioProbe ??= Promise.resolve()
      .then(() => (this.sessions.get(session.id) === session ? this.mediaRepository.probe(originalPath) : undefined))
      .then((info) => info?.audioStreams.find(({ index }) => index === audio.index) ?? null)
      .catch((error: unknown) => {
        this.logger.warn(`Could not verify HLS audio compatibility for asset ${session.assetId}: ${error}`);
        return null;
      });
    return (await session.audioProbe) ?? audio;
  }

  private failSession(session: Session, error: string) {
    this.websocketRepository.serverSend('HlsSessionResult', { sessionId: session.id, error });
    return this.onSessionEnd({ sessionId: session.id });
  }

  private attachProcessHandlers(process: ChildProcess, session: Session, variantIndex: number) {
    let stderr = '';
    const variantDir = StorageCore.getHlsVariantFolder({
      ownerId: session.ownerId,
      sessionId: session.id,
      variantIndex,
    });

    // hlsenc writes each segment as `seg_K.m4s.tmp` then renames to
    // `seg_K.m4s`. The rename event fires the moment the renamed file is
    // observable — the only signal we need to tell the API worker the
    // segment is ready to serve.
    const watcher = this.storageRepository.watchDir(variantDir, (eventType, filename) => {
      if (eventType !== 'rename' || !filename || session.process !== process) {
        return;
      }
      const match = HLS_SEGMENT_FILENAME_REGEX.exec(filename);
      if (!match) {
        return;
      }
      const segmentIndex = Number.parseInt(match[1]);
      const expected = session.lastCompletedSegment === null ? session.startSegment : session.lastCompletedSegment + 1;
      // Ignore stale events from old process after seek
      if (expected === null || segmentIndex !== expected) {
        return;
      }
      session.lastCompletedSegment = segmentIndex;
      this.websocketRepository.serverSend('HlsSegmentResult', {
        sessionId: session.id,
        variantIndex,
        segmentIndex,
      });
      this.applyBackpressure(session);
    });
    watcher.on('error', (error) => {
      this.logger.error(`watcher error for ${variantDir}: ${error}`);
    });

    process.stderr!.on('data', (chunk: Buffer) => {
      if (session.process !== process) {
        return;
      }
      stderr = (stderr + chunk.toString()).slice(-64 * 1024);
    });

    process.on('exit', (code) => {
      watcher.close();
      if (session.process !== process || session.variantIndex !== variantIndex) {
        return;
      }
      session.paused = false;
      session.process = null;
      session.lastCompletedSegment = null;

      if (!code) {
        return;
      }

      this.logger.error(
        `FFmpeg exited with code ${code} for variant ${variantIndex} asset ${session.assetId}\n${stderr}`,
      );
      void this.failSession(session, `Transcoding process exited unexpectedly with code ${code}`).catch((error) =>
        this.logger.error(`Failed to end session ${session.id} after ffmpeg exit: ${error}`),
      );
    });
  }

  private stopTranscode(session: Session) {
    if (!session.process) {
      return;
    }
    // SIGTERM makes it rename .tmp segments to .m4s even if they're still incomplete
    session.process.kill('SIGKILL');
    session.process = null;
    session.lastCompletedSegment = null;
    session.paused = false;
    this.logger.debug(`Stopped transcoding for session ${session.id}`);
  }

  private pauseTranscode(session: Session) {
    if (session.paused || !session.process) {
      return;
    }
    session.process.kill('SIGSTOP');
    session.paused = true;
    this.logger.debug(`Paused transcoding for session ${session.id}`);
  }

  private resumeTranscode(session: Session) {
    if (!session.paused || !session.process) {
      return;
    }
    session.process.kill('SIGCONT');
    session.paused = false;
    this.logger.debug(`Resumed transcoding for session ${session.id}`);
  }

  private async removeSessionDir(session: { ownerId: string; id: string }) {
    const dir = StorageCore.getHlsSessionFolder({ ownerId: session.ownerId, sessionId: session.id });
    try {
      await this.storageRepository.unlinkDir(dir, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
      this.logger.warn(`Session dir ${dir} does not exist.`);
    }
  }

  private removeInactiveSessions() {
    const cutoff = Date.now() - HLS_INACTIVITY_TIMEOUT_MS;
    for (const session of this.sessions.values()) {
      for (const [index, rendition] of session.renditions ?? []) {
        if (rendition.lastActivityTime.getTime() < cutoff) {
          session.renditions!.delete(index);
          this.stopTranscode(rendition);
        }
      }
    }
    const inactiveSessions = this.sessions.values().filter((s) => s.lastActivityTime.getTime() < cutoff);
    return Promise.all(
      inactiveSessions.map(async (session) => {
        try {
          this.websocketRepository.serverSend('HlsSessionEnd', { sessionId: session.id });
          await this.onSessionEnd({ sessionId: session.id });
        } catch (error) {
          this.logger.error(`Failed to sweep inactive HLS session ${session.id}: ${error}`);
        }
      }),
    );
  }

  private removeExpiredSessions() {
    return this.databaseRepository.withLock(DatabaseLock.HlsSessionCleanup, async () => {
      const expiredSessions = await this.videoStreamRepository.getExpiredSessions();
      await Promise.all(
        expiredSessions.map(async (session) => {
          await this.removeSessionDir(session);
          await this.videoStreamRepository.deleteSession(session.id);
        }),
      );
    });
  }
}
