import { Injectable } from '@nestjs/common';
import { OnEvent } from 'src/decorators.js';
import { ImmichWorker, QueueName } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

/**
Wedge detector for the facial recognition queue. The withLock timeout and
job retries already self-heal handler hangs; what no code fix can catch is
the whole worker going quiet — a stalled consumer, a wedged BullMQ install,
or a poison job burning its retries in a hang loop. Those all share one
signature: the queue's total job counts stop moving while jobs are still
pending.

Tracks the sum of the BullMQ state buckets (waiting + active + delayed +
failed) once per tick. Any movement between ticks counts as progress —
including failures — so slow drains and backoff delays do not fire the
alarm. Four consecutive flat ticks (~20 minutes) with jobs pending raises
an alert, repeats hourly while still flat, and posts a resolution notice
when movement resumes.
*/
@Injectable()
export class QueueWatchdogService {
  private static readonly TICK_EXPRESSION = '*/5 * * * *';
  private static readonly FLAT_TICKS_TO_ALERT = 4;
  private static readonly REPEAT_ALERT_MS = 60 * 60_000;

  private readonly watchedQueue = QueueName.FacialRecognition;
  private readonly state = { lastTotal: undefined as number | undefined, flatTicks: 0, alerted: false, lastAlertAt: 0 };
  private webhookUrl: string | undefined;

  constructor(
    private configRepository: ConfigRepository,
    private cronRepository: CronRepository,
    private jobRepository: JobRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(QueueWatchdogService.name);
  }

  @OnEvent({ name: 'ConfigInit', workers: [ImmichWorker.Microservices] })
  onConfigInit(_: ArgOf<'ConfigInit'>) {
    this.webhookUrl = this.configRepository.getEnv().queueWatchdog.discordWebhookUrl;
    this.cronRepository.create({
      name: 'queueWatchdog',
      expression: QueueWatchdogService.TICK_EXPRESSION,
      onTick: () => {
        void this.check().catch((error: Error) => this.logger.warn(`Watchdog tick failed: ${error.message}`));
      },
      start: true,
    });
    this.logger.log(`Queue watchdog started (${this.webhookUrl ? 'discord alerts on' : 'log-only'})`);
  }

  private async check(): Promise<void> {
    const counts = await this.jobRepository.getJobCounts(this.watchedQueue);
    const total = counts.waiting + counts.active + counts.delayed + counts.failed;
    const { lastTotal } = this.state;

    if (lastTotal === undefined) {
      this.state.lastTotal = total;
      return;
    }

    this.state.lastTotal = total;
    if (total !== lastTotal) {
      if (this.state.alerted) {
        this.state.alerted = false;
        this.state.flatTicks = 0;
        const message = `${this.watchedQueue} queue is moving again (${total} job(s) pending)`;
        this.logger.log(message);
        void this.notify(message, 0x2e_cc_71);
      }
      return;
    }

    if (total === 0) {
      return; // nothing queued — idle, not a wedge
    }
    if (await this.jobRepository.isPaused(this.watchedQueue)) {
      return; // deliberate pause
    }

    this.state.flatTicks += 1;
    if (this.state.flatTicks < QueueWatchdogService.FLAT_TICKS_TO_ALERT) {
      return;
    }

    const flatMinutes = this.state.flatTicks * 5;
    const now = Date.now();
    if (now - this.state.lastAlertAt < QueueWatchdogService.REPEAT_ALERT_MS) {
      return;
    }

    this.state.alerted = true;
    this.state.lastAlertAt = now;
    const message =
      `${this.watchedQueue} queue appears wedged: ${total} job(s) pending, ` +
      `no movement for ${flatMinutes} minutes (waiting=${counts.waiting} active=${counts.active} ` +
      `failed=${counts.failed} delayed=${counts.delayed}). ` +
      `A hung in-process handler is the usual cause — \`docker restart im-s\` clears it; ` +
      `the withLock timeout should surface the stuck job in the logs if it is a handler hang.`;
    this.logger.warn(message);
    void this.notify(message, 0xe7_4c_3c);
  }

  private async notify(message: string, color: number): Promise<void> {
    if (!this.webhookUrl) {
      return;
    }
    try {
      await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ embeds: [{ title: 'Queue watchdog', description: message, color }] }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error: Error | unknown) {
      this.logger.warn(`Queue watchdog discord post failed: ${error instanceof Error ? error.message : error}`);
    }
  }
}
