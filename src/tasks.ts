import cron from "node-cron";
import dayjs from "dayjs";
import { updateVtbSubscriptionNames, type MizConfig, type VtbConfig } from "@/config";
import { isGroupMessageUnavailableError, type Gateway } from "@/gateway";
import type { Logger } from "@/logger";
import {
  createFf14PriceAlertMentionMessage,
  createFf14PriceAlertKey,
  FF14_REGION_NAMES,
  formatFf14BatchAlertMessages,
  formatFf14MarketMessages,
  getFf14LowPriceListingKeys,
  getLowestMarketPrice,
  queryFf14Batch,
  queryFf14Market,
  selectFf14BatchAlertItems,
} from "@/ff14";
import { createWallpaperMessage, getDailyWallpaper, getWallpaperSendDelayMs } from "@/wallpaper";
import { settleWithConcurrency, startWithConcurrency } from "@/concurrency";
import { getGroupIds } from "@/group-ids";
import { deliverUnsentNews, fetchFinanceNews, formatScheduledNewsItems } from "@/news";
import { createExclusiveCronTask, type ScheduledTaskRuntime } from "@/scheduled-task";
import { serializeError } from "@/errors";
import { getBilibiliCredentialHeader } from "@/bilibili-credential";
import { onFf14AlertChange } from "@/ff14-alert-runtime";
import {
  onVtbSubscriptionChange,
  replaceVtbSubscriptionGroup,
} from "@/vtb-subscription-runtime";
import {
  cleanupStaleVtbImageFiles,
  closeVtbRepository,
  createVtbNotificationMessage,
  formatDynamicMessage,
  formatLiveMessage,
  formatOfflineMessage,
  getVtbDynamicKey,
  getVtbGuardSnapshot,
  getVtbNewGuardContributions,
  findVtbNameChanges,
  getVtbRepository,
  getVtbCardInfo,
  getVtbCardInfos,
  getVtbDynamics,
  getVtbImageFile,
  getVtbLiveStats,
  getVtbLiveInfos,
  prependVtbAtAllMention,
  resolveTrackedVtbStreamer,
  syncVtbSubscriptionNames,
  type VtbCardInfo,
  type VtbDynamicFeed,
  type VtbLiveInfo,
  type VtbLiveStats,
  type VtbStreamer,
} from "@/vtb";
import { createVtbLiveEventManager, type VtbLiveEventNotification } from "@/vtb-live-events";
import {
  formatVtbBattery,
  formatVtbContributionBatchMessage,
  meetsVtbContributionThreshold,
} from "@/vtb-contribution";

const ALL_GROUPS_DELIVERED_MARKER = "*";
const SCHEDULED_DELIVERY_CONCURRENCY = 5;
const FF14_PRICE_ALERT_DELIVERY_RETENTION_MS = 3 * 24 * 60 * 60_000;
const FF14_BATCH_SELL_ALERT_MENTION = "FF14 售卖提醒，请看上面。";
const VTB_INITIAL_DYNAMIC_MAX_AGE_MS = 60 * 60_000;
const vtbPollingIntervalCache = new Map<string, number>();
/** 共享目录里过期图片的清理间隔；图片文件保留期为 24 小时。 */
const VTB_IMAGE_CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;

type VtbPollState = {
  dynamicCursor: number;
  dynamicRetryMids: Set<string>;
  cardInfos: Map<string, VtbCardInfo & { expiresAt: number }>;
  livePollInterruptedAt?: number;
  lastImageCleanupAt?: number;
};

type VtbSubscriptionGroup = {
  groupId: string | number;
  live: boolean;
  atAll: boolean;
  dynamic: boolean;
  dynamicAtAll: boolean;
  contribution: boolean;
};

type VtbResolvedSubscription = {
  streamerName: string;
  groups: Map<string, VtbSubscriptionGroup>;
  streamer: VtbStreamer;
};

export const getUndeliveredVtbLiveEndGroupIds = (
  currentGroupIds: readonly (string | number)[],
  liveDeliveredGroupIds: readonly string[],
  endDeliveredGroupIds: readonly string[],
) => {
  if (endDeliveredGroupIds.includes(ALL_GROUPS_DELIVERED_MARKER)) {
    return [];
  }

  const liveDeliveredGroups = new Set(liveDeliveredGroupIds);
  const endDeliveredGroups = new Set(endDeliveredGroupIds);
  return currentGroupIds.filter((groupId) => {
    const groupKey = String(groupId);
    return liveDeliveredGroups.has(groupKey) && !endDeliveredGroups.has(groupKey);
  });
};

export type TaskRuntime = ScheduledTaskRuntime;

export const startScheduledTasks = async (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
): Promise<TaskRuntime> => {
  const startedTasks: TaskRuntime[] = [];
  try {
    startedTasks.push(startFf14PriceAlertTask(config, gateway, logger));
    startedTasks.push(startWallpaperTask(config, gateway, logger));
    startedTasks.push(startNewsTask(config, gateway, logger));
    startedTasks.push(await startReminderTask(config, gateway, logger));
    startedTasks.push(await startScheduleTask(config, gateway, logger));
    startedTasks.push(await startActivityTask(config, gateway, logger));
    startedTasks.push(await startTodoTask(config, gateway, logger));
    startedTasks.push(startVtbNameSyncTask(config, logger));
    startedTasks.push(await startVtbTask(config, gateway, logger));
    return { stop: () => stopTaskRuntime(startedTasks) };
  } catch (error) {
    try {
      await stopTaskRuntime(startedTasks);
    } catch (stopError) {
      logger.warn("plugin", "partially started tasks failed to stop cleanly", stopError);
    }
    throw error;
  }
};

const stopTaskRuntime = async (tasks: readonly TaskRuntime[]) => {
  let failure: unknown;
  try {
    await stopTasks(tasks);
  } catch (error) {
    failure = error;
  }

  try {
    await closeVtbRepository();
  } catch (error) {
    failure ??= error;
  }

  if (failure) {
    throw failure;
  }
};

const stopTasks = async (tasks: readonly TaskRuntime[]) => {
  const results = await Promise.allSettled(tasks.map((task) => task.stop()));
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) {
    throw failure.reason;
  }
};

const startScheduleTask = async (config: MizConfig, gateway: Gateway, logger: Logger): Promise<TaskRuntime> => {
  if (!config.schedule.enabled) {
    logger.info("plugin", "schedule task disabled: config switch is off");
    return createNoopTask();
  }

  const cronExpression = config.schedule.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "schedule task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  let repository;
  try {
    repository = await getVtbRepository(config);
    await repository.ensureScheduleStorage();
  } catch (error) {
    logger.error("plugin", "schedule task disabled: database initialization failed", error);
    return createNoopTask();
  }

  const runTask = async () => {
    const events = await repository.claimDueScheduleEvents(new Date(), config.schedule.batchSize);
    await settleWithConcurrency(events, SCHEDULED_DELIVERY_CONCURRENCY, async (event) => {
        try {
          await gateway.sendGroupMessageWithoutRetry(event.groupId, [
            { type: "at", data: { qq: event.creatorId } },
            {
              type: "text",
              data: {
                text: ` 📅 日程要开场啦\n「${event.content}」\n⏰ ${dayjs(event.eventAt).format("YYYY年MM月DD日 HH:mm")}\n准备一下，别错过时间。`,
              },
            },
          ]);
          logger.info("plugin", "schedule reminder sent", { displayId: event.displayId, groupId: event.groupId });
        } catch (error) {
          try {
            await repository.releaseScheduleEventClaim(event);
          } catch (releaseError) {
            logger.error("plugin", "schedule reminder claim could not be released", {
              displayId: event.displayId,
              groupId: event.groupId,
              error: normalizeError(releaseError),
            });
          }
          logGroupDeliveryFailure(logger, "schedule reminder delivery failed after claiming", {
            displayId: event.displayId,
            groupId: event.groupId,
          }, error);
        }
    });

    await repository.cleanupFinishedScheduleEvents();
  };

  logger.info("plugin", "schedule task started", { cronExpression, reminderMinutes: config.schedule.reminderMinutes });
  return createExclusiveCronTask({
    cronExpression,
    taskName: "schedule task",
    logger,
    run: runTask,
    skippedMessage: "schedule task skipped: previous run is still active",
    failureMessage: "schedule task failed",
    shutdownFailureMessage: "schedule task ended with an error during shutdown",
  });
};

const startActivityTask = async (config: MizConfig, gateway: Gateway, logger: Logger): Promise<TaskRuntime> => {
  if (!config.activity.enabled) {
    logger.info("plugin", "activity task disabled: config switch is off");
    return createNoopTask();
  }

  const cronExpression = config.activity.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "activity task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  let repository;
  try {
    repository = await getVtbRepository(config);
    await repository.ensureActivityStorage();
  } catch (error) {
    logger.error("plugin", "activity task disabled: database initialization failed", error);
    return createNoopTask();
  }

  const runTask = async () => {
    const activities = await repository.claimDueActivities(new Date(), config.activity.batchSize);
    await settleWithConcurrency(activities, SCHEDULED_DELIVERY_CONCURRENCY, async (activity) => {
        try {
          const participantIds = activity.registrations.length > 0
            ? activity.registrations.map((registration) => registration.userId)
            : [activity.creatorId];
          const mentions = Array.from(new Set(participantIds)).flatMap((userId) => [
            { type: "at", data: { qq: userId } },
            { type: "text", data: { text: " " } },
          ]);
          await gateway.sendGroupMessageWithoutRetry(activity.groupId, [
            ...mentions,
            {
              type: "text",
              data: {
                text: `🎊 活动快开场啦\n#${activity.displayId} · 「${activity.content}」\n⏰ ${dayjs(activity.eventAt).format("YYYY年M月D日 HH:mm")}\n报过名的朋友，准备集合！`,
              },
            },
          ]);
          logger.info("plugin", "activity reminder sent", {
            displayId: activity.displayId,
            groupId: activity.groupId,
            participantCount: activity.registrations.length,
          });
        } catch (error) {
          try {
            await repository.releaseActivityClaim(activity);
          } catch (releaseError) {
            logger.error("plugin", "activity reminder claim could not be released", {
              displayId: activity.displayId,
              groupId: activity.groupId,
              error: normalizeError(releaseError),
            });
          }
          logGroupDeliveryFailure(logger, "activity reminder delivery failed after claiming", {
            displayId: activity.displayId,
            groupId: activity.groupId,
          }, error);
        }
    });
    await repository.cleanupFinishedActivities();
  };

  logger.info("plugin", "activity task started", {
    cronExpression,
    reminderMinutes: config.activity.reminderMinutes,
  });
  return createExclusiveCronTask({
    cronExpression,
    taskName: "activity task",
    logger,
    run: runTask,
    skippedMessage: "activity task skipped: previous run is still active",
    failureMessage: "activity task failed",
    shutdownFailureMessage: "activity task ended with an error during shutdown",
  });
};

const startTodoTask = async (config: MizConfig, gateway: Gateway, logger: Logger): Promise<TaskRuntime> => {
  if (!config.todo.enabled) {
    logger.info("plugin", "todo task disabled: config switch is off");
    return createNoopTask();
  }

  const cronExpression = config.todo.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "todo task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  let repository;
  try {
    repository = await getVtbRepository(config);
    await repository.ensureTodoStorage();
  } catch (error) {
    logger.error("plugin", "todo task disabled: database initialization failed", error);
    return createNoopTask();
  }

  const runTask = async () => {
    const todos = await repository.claimDueTodos(new Date(), config.todo.batchSize);
    await settleWithConcurrency(todos, SCHEDULED_DELIVERY_CONCURRENCY, async (todo) => {
        try {
          const targetId = todo.assigneeId ?? todo.creatorId;
          await gateway.sendGroupMessageWithoutRetry(todo.groupId, [
            { type: "at", data: { qq: targetId } },
            {
              type: "text",
              data: {
                text: ` ⏰ 待办快到点啦\n#${todo.displayId} · 「${todo.content}」\n截止于 ${dayjs(todo.dueAt).format("YYYY年M月D日 HH:mm")}\n完成后发 miz todo done ${todo.displayId} 打个勾吧。`,
              },
            },
          ]);
          logger.info("plugin", "todo reminder sent", { displayId: todo.displayId, groupId: todo.groupId });
        } catch (error) {
          try {
            await repository.releaseTodoClaim(todo);
          } catch (releaseError) {
            logger.error("plugin", "todo reminder claim could not be released", {
              displayId: todo.displayId,
              groupId: todo.groupId,
              error: normalizeError(releaseError),
            });
          }
          logGroupDeliveryFailure(logger, "todo reminder delivery failed after claiming", {
            displayId: todo.displayId,
            groupId: todo.groupId,
          }, error);
        }
    });
    await repository.cleanupFinishedTodos();
  };

  logger.info("plugin", "todo task started", { cronExpression, reminderMinutes: config.todo.reminderMinutes });
  return createExclusiveCronTask({
    cronExpression,
    taskName: "todo task",
    logger,
    run: runTask,
    skippedMessage: "todo task skipped: previous run is still active",
    failureMessage: "todo task failed",
    shutdownFailureMessage: "todo task ended with an error during shutdown",
  });
};

const startReminderTask = async (config: MizConfig, gateway: Gateway, logger: Logger): Promise<TaskRuntime> => {
  if (!config.reminder.enabled) {
    logger.info("plugin", "reminder task disabled: config switch is off");
    return createNoopTask();
  }

  const cronExpression = config.reminder.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "reminder task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  let repository;
  try {
    repository = await getVtbRepository(config);
    await repository.ensureReminderStorage();
  } catch (error) {
    logger.error("plugin", "reminder task disabled: database initialization failed", error);
    return createNoopTask();
  }

  const runTask = async () => {
    const reminders = await repository.claimDueReminders(new Date(), config.reminder.batchSize);
    await settleWithConcurrency(reminders, SCHEDULED_DELIVERY_CONCURRENCY, async (reminder) => {
        try {
          await gateway.sendGroupMessageWithoutRetry(reminder.groupId, [
            { type: "at", data: { qq: reminder.targetId } },
            { type: "text", data: { text: ` 🔔 时间到啦：${reminder.content}` } },
          ]);
          logger.info("plugin", "reminder sent", { id: reminder.id, groupId: reminder.groupId });
        } catch (error) {
          try {
            await repository.releaseReminderClaim(reminder);
          } catch (releaseError) {
            logger.error("plugin", "reminder claim could not be released", {
              id: reminder.id,
              groupId: reminder.groupId,
              error: normalizeError(releaseError),
            });
          }
          logGroupDeliveryFailure(logger, "reminder delivery failed after claiming", {
            id: reminder.id,
            groupId: reminder.groupId,
          }, error);
        }
    });
  };

  logger.info("plugin", "reminder task started", { cronExpression });
  return createExclusiveCronTask({
    cronExpression,
    taskName: "reminder task",
    logger,
    run: runTask,
    skippedMessage: "reminder task skipped: previous run is still active",
    failureMessage: "reminder task failed",
    shutdownFailureMessage: "reminder task ended with an error during shutdown",
  });
};

const startVtbNameSyncTask = (config: MizConfig, logger: Logger): TaskRuntime => {
  if (!config.vtb.enabled || config.vtb.subscriptions.length === 0) {
    return createNoopTask();
  }

  if (!hasVtbApiEndpoints(config.vtb)) {
    logger.warn("plugin", "vtb name sync task disabled: required API URLs are missing");
    return createNoopTask();
  }

  const cronExpression = config.vtb.nameSyncCron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "vtb name sync task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  const runTask = async () => {
    const { databaseSync, renamed, roomUpdated, failed } = await syncVtbSubscriptionNames(config);
      if (databaseSync.removed.length > 0) {
        logger.info("plugin", "vtb streamers removed because they are absent from subscription config", {
          streamers: databaseSync.removed,
        });
      }
      if (renamed.length > 0) {
        await updateVtbSubscriptionNames(new Map(renamed.map((item) => [item.previousName, item.name])));
        // Config persistence triggers a reload; the active snapshot stays immutable.
        logger.info("plugin", "vtb subscription names updated", { renamed });
      }
      if (roomUpdated.length > 0) {
        logger.info("plugin", "vtb live room IDs updated", { roomUpdated });
      }
      if (failed.length > 0) {
        logger.warn("plugin", "vtb name sync skipped some streamers", { streamers: failed });
      }
  };

  logger.info("plugin", "vtb name sync task started", { cronExpression });
  return createExclusiveCronTask({
    cronExpression,
    taskName: "vtb name sync task",
    logger,
    run: runTask,
    skippedMessage: "vtb name sync task skipped: previous run is still active",
    failureMessage: "vtb name sync task failed",
    shutdownFailureMessage: "vtb name sync task ended with an error during shutdown",
  });
};

const startVtbTask = async (config: MizConfig, gateway: Gateway, logger: Logger): Promise<TaskRuntime> => {
  if (!config.vtb.enabled) {
    logger.info("plugin", "vtb task disabled: config switch is off");
    return createNoopTask();
  }

  if (!hasVtbLiveApiEndpoints(config.vtb)) {
    logger.warn("plugin", "vtb task disabled: required API URLs are missing");
    return createNoopTask();
  }

  const cronExpression = config.vtb.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "vtb task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  let repository;
  try {
    repository = await getVtbRepository(config);
  } catch (error) {
    logger.error("plugin", "vtb task disabled: database initialization failed", error);
    return createNoopTask();
  }

  const pollState: VtbPollState = {
    dynamicCursor: 0,
    dynamicRetryMids: new Set(),
    cardInfos: new Map(),
    livePollInterruptedAt: undefined,
  };
  let pollingConfig = config;
  const contributionBatches = new Map<string, {
    events: VtbLiveEventNotification[];
    groupIds: Array<string | number>;
    startedAt: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const getContributionBatchTiming = () => {
    const windowMs = Math.max(1_000, Math.floor(pollingConfig.vtb.contributionBatchWindowMs));
    const maxWaitMs = Math.max(10_000, Math.floor(pollingConfig.vtb.contributionBatchMaxWaitMs));
    return { windowMs, maxWaitMs };
  };
  const flushContributionBatch = async (key: string) => {
    const batch = contributionBatches.get(key);
    if (!batch) return;
    contributionBatches.delete(key);
    clearTimeout(batch.timer);
    if (batch.events.length === 0 || batch.groupIds.length === 0) return;
    const currentGroupIds = getCurrentContributionGroupIds(batch.events[0]);
    if (currentGroupIds.length === 0) return;
    const groupIds = batch.groupIds.filter((groupId) =>
      currentGroupIds.some((currentGroupId) => String(currentGroupId) === String(groupId)),
    );
    if (groupIds.length === 0) return;
    const displayEvents = batch.events.map((event) => ({
      userName: event.userName,
      kind: event.kind === "super-chat" ? "super-chat" as const : "gift" as const,
      amount: event.amount,
      count: event.count,
      itemName: event.itemName,
    }));
    const thresholdRmb = Number.isFinite(pollingConfig.vtb.contributionMinAmount)
      ? pollingConfig.vtb.contributionMinAmount
      : 50;
    if (!meetsVtbContributionThreshold(displayEvents, thresholdRmb)) return;
    const message = createVtbNotificationMessage(formatVtbContributionBatchMessage(displayEvents, {
      streamerName: batch.events[0].streamerName,
      liveRoomUrl: formatVtbEventRoomUrl(batch.events[0].roomId, pollingConfig.vtb.liveWebUrl),
    }));
    await sendVtbGroupMessage(groupIds, message, gateway, logger, "contribution", batch.events[0].userName);
  };
  const flushContributionBatches = async (streamerMid?: string, sessionStart?: Date) => {
    const keys = [...contributionBatches.entries()]
      .filter(([, batch]) => (streamerMid === undefined || batch.events[0]?.streamerMid === streamerMid) &&
        (sessionStart === undefined || batch.events[0]?.sessionStart.getTime() === sessionStart.getTime()))
      .map(([key]) => key);
    await Promise.all(keys.map(async (key) => {
      try {
        await flushContributionBatch(key);
      } catch (error) {
        logger.warn("plugin", "vtb contribution batch delivery failed", normalizeError(error));
      }
    }));
  };
  const queueContributionBatch = (event: VtbLiveEventNotification) => {
    const groupIds = [...new Map(event.groupIds.map((groupId) => [String(groupId), groupId])).values()];
    if (groupIds.length === 0) return;
    const groupKey = groupIds.map(String).sort().join(",");
    const key = `${event.streamerMid}:${event.sessionStart.getTime()}:${groupKey}`;
    const current = contributionBatches.get(key);
    if (current) {
      current.events.push(event);
      clearTimeout(current.timer);
      const { windowMs, maxWaitMs } = getContributionBatchTiming();
      const remainingMaxWait = Math.max(0, maxWaitMs - (Date.now() - current.startedAt));
      current.timer = setTimeout(() => {
        void flushContributionBatch(key).catch((error) => {
          logger.warn("plugin", "vtb contribution batch delivery failed", normalizeError(error));
        });
      }, Math.min(windowMs, remainingMaxWait));
      return;
    }
    const { windowMs, maxWaitMs } = getContributionBatchTiming();
    const batch = {
      events: [event],
      groupIds,
      startedAt: Date.now(),
      timer: setTimeout(() => {
        void flushContributionBatch(key).catch((error) => {
          logger.warn("plugin", "vtb contribution batch delivery failed", normalizeError(error));
        });
      }, Math.min(windowMs, maxWaitMs)),
    };
    contributionBatches.set(key, batch);
  };
  const getCurrentContributionGroupIds = (event: Pick<VtbLiveEventNotification, "streamerName" | "groupIds">) => {
    const currentGroupIds = new Set(
      pollingConfig.vtb.subscriptions
        .filter((subscription) => subscription.contributionStreamers?.includes(event.streamerName) === true)
        .map((subscription) => String(subscription.groupId)),
    );
    return event.groupIds.filter((groupId) => currentGroupIds.has(String(groupId)));
  };
  const liveEventManager = createVtbLiveEventManager(config.vtb, repository, logger, async (event) => {
    const groupIds = getCurrentContributionGroupIds(event);
    if (groupIds.length === 0) return;
    const currentEvent = groupIds.length === event.groupIds.length ? event : { ...event, groupIds };
    const displayEvent = await resolveVtbContributionUserName(currentEvent, pollingConfig.vtb, logger);
    if (displayEvent.kind === "gift" || displayEvent.kind === "super-chat") {
      queueContributionBatch(displayEvent);
      return;
    }
    const message = createVtbNotificationMessage(formatContributionMessage(displayEvent, pollingConfig.vtb.liveWebUrl));
    await sendVtbGroupMessage(displayEvent.groupIds, message, gateway, logger, "contribution", displayEvent.userName);
  });
  const runTask = () => pollingConfig.vtb.subscriptions.length === 0
    ? Promise.resolve()
    : pollVtbSubscriptions(pollingConfig, gateway, logger, repository, pollState, liveEventManager, flushContributionBatches);

  logger.info("plugin", "vtb task started", {
    cronExpression,
    subscriptions: config.vtb.subscriptions.length,
    dynamicPollMinutes: config.vtb.dynamicPollMinutes,
    dynamicConcurrency: config.vtb.dynamicConcurrency,
    cardCacheMinutes: config.vtb.cardCacheMinutes,
  });

  const task = createExclusiveCronTask({
    cronExpression,
    taskName: "vtb task",
    logger,
    run: runTask,
    failureMessage: "vtb task failed",
    shutdownFailureMessage: "vtb task ended with an error during shutdown",
  });
  const detachSubscriptionListener = onVtbSubscriptionChange(({ groupId, subscriptions }) => {
    const nextSubscriptions = replaceVtbSubscriptionGroup(
      pollingConfig.vtb.subscriptions,
      subscriptions,
      groupId,
    );
    pollingConfig = {
      ...pollingConfig,
      vtb: { ...pollingConfig.vtb, subscriptions: nextSubscriptions },
    };
    logger.info("plugin", "vtb runtime subscription refreshed", {
      groupId,
      streamers: nextSubscriptions.find((subscription) =>
        String(subscription.groupId) === String(groupId))?.streamers ?? [],
    });
    task.trigger();
  });
  // Prime the live state immediately; waiting for the first cron boundary can
  // otherwise miss short streams and delays legacy guard-baseline capture.
  task.trigger();
  return {
    stop: async () => {
      detachSubscriptionListener();
      await liveEventManager.stopAll();
      await flushContributionBatches();
      await task.stop();
    },
  };
};

export const isVtbInitialDynamicRecent = (publishedAt: Date, now = Date.now()) =>
  now - publishedAt.getTime() < VTB_INITIAL_DYNAMIC_MAX_AGE_MS;

/**
 * Once a streamer has a persisted delivery state, a different dynamic key is
 * known to be unseen even if the bot was offline longer than one polling
 * window. Do not turn that exact, recoverable case into a permanent skip.
 */
export const shouldDeliverVtbDynamic = (options: {
  isNewDynamic: boolean;
  hasPersistedState: boolean;
  isRecent: boolean;
  recoveredAfterRetry: boolean;
}) => options.isNewDynamic && (
  options.hasPersistedState || options.isRecent || options.recoveredAfterRetry
);

const pollVtbSubscriptions = async (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
  repository: Awaited<ReturnType<typeof getVtbRepository>>,
  pollState: VtbPollState,
  liveEventManager: ReturnType<typeof createVtbLiveEventManager>,
  flushContributionBatches: (streamerMid: string, sessionStart?: Date) => Promise<void>,
) => {
  logger.info("plugin", "vtb poll started", { subscriptions: config.vtb.subscriptions.length });

  if (
    pollState.lastImageCleanupAt === undefined ||
    Date.now() - pollState.lastImageCleanupAt >= VTB_IMAGE_CLEANUP_INTERVAL_MS
  ) {
    pollState.lastImageCleanupAt = Date.now();
    try {
      const removedImages = await cleanupStaleVtbImageFiles(config.vtb);
      if (removedImages.length > 0) {
        logger.info("plugin", "removed stale vtb image files", { count: removedImages.length });
      }
    } catch (error) {
      logger.warn("plugin", "vtb image cleanup failed", normalizeError(error));
    }
  }
  const streamerGroups = new Map<string, Map<string, VtbSubscriptionGroup>>();
  for (const subscription of config.vtb.subscriptions) {
    const streamers = new Set([...subscription.streamers, ...(subscription.dynamicStreamers ?? [])]);
    for (const streamer of streamers) {
      const groups = streamerGroups.get(streamer) ?? new Map<string, VtbSubscriptionGroup>();
      const groupKey = String(subscription.groupId);
      const existing = groups.get(groupKey);
      groups.set(groupKey, {
        groupId: existing?.groupId ?? subscription.groupId,
        live: existing?.live === true || subscription.streamers.includes(streamer),
        atAll: existing?.atAll === true || subscription.atAllStreamers?.includes(streamer) === true,
        dynamic: existing?.dynamic === true || subscription.dynamicStreamers?.includes(streamer) === true,
        dynamicAtAll: existing?.dynamicAtAll === true || subscription.dynamicAtAllStreamers?.includes(streamer) === true,
        contribution: existing?.contribution === true || subscription.contributionStreamers?.includes(streamer) === true,
      });
      streamerGroups.set(streamer, groups);
    }
  }

  const pushCache = new Map<
    string,
    Promise<{
      streamer: VtbStreamer;
      live: VtbLiveInfo;
      fans?: number;
      fanClub?: number;
      guards?: number;
      avatarUrl?: string;
    }>
  >();
  const recoveredDynamicMids = new Set<string>();

  try {
    const resolvedSubscriptions: VtbResolvedSubscription[] = [];
    for (const [streamerName, groups] of streamerGroups) {
      try {
        const streamer = await resolveTrackedVtbStreamer(streamerName, config.vtb, repository);
        if (!streamer) {
          logger.warn("plugin", "vtb streamer not found", { streamerName });
          continue;
        }
        resolvedSubscriptions.push({ streamerName, groups, streamer });
      } catch (error) {
        logger.error("plugin", "vtb subscription resolution failed", { streamerName, error: normalizeError(error) });
      }
    }

    // A streamer can occur in several groups, and a nickname can temporarily
    // differ between configuration and the database after a rename. Merge by
    // stable MID before any polling or delivery work so each streamer is
    // queried once and its feed is fanned out to all subscribed groups.
    const uniqueStreamerSubscriptions = mergeVtbSubscriptionsByMid(resolvedSubscriptions);
    logger.info("plugin", "vtb poll streamers resolved", {
      count: uniqueStreamerSubscriptions.length,
      liveEventListeners: uniqueStreamerSubscriptions.filter((subscription) =>
        [...subscription.groups.values()].some((group) => group.live),
      ).map((subscription) => subscription.streamer.mid),
      contributionNotifications: uniqueStreamerSubscriptions.filter((subscription) =>
        [...subscription.groups.values()].some((group) => group.contribution),
      ).map((subscription) => subscription.streamer.mid),
    });

    let liveInfos: Map<string, VtbLiveInfo>;
    try {
      liveInfos = await getVtbLiveInfos(
        uniqueStreamerSubscriptions.map((subscription) => subscription.streamer),
        config.vtb,
      );
      logger.info("plugin", "vtb live statuses fetched", {
        live: [...liveInfos.values()].filter((live) => live.isLive).map((live) => live.name),
      });
    } catch (error) {
      pollState.livePollInterruptedAt ??= Date.now();
      logger.error("plugin", "vtb batch live request failed", normalizeError(error));
      return;
    }

    const livePollInterruptedAt = pollState.livePollInterruptedAt;
    pollState.livePollInterruptedAt = undefined;

    const streamerMids = Array.from(new Set(
      uniqueStreamerSubscriptions.map((subscription) => subscription.streamer.mid),
    ));
    const now = Date.now();
    // Dynamic feeds still require the persisted Bilibili login. Follower and
    // fan-club totals come from the documented live APIs; cached values remain
    // available when an upstream response is partial or temporarily blocked.
    const hasBilibiliCredential = await getBilibiliCredentialHeader()
      .then((header) => Boolean(header))
      .catch(() => false);
    const cardCacheMs = config.vtb.cardCacheMinutes * 60_000;
    const liveNameChangedMids = new Set(
      uniqueStreamerSubscriptions.flatMap(({ streamer }) => {
        const liveName = liveInfos.get(streamer.mid)?.name.trim();
        return liveName && liveName !== streamer.name ? [streamer.mid] : [];
      }),
    );
    const cardRefreshMids = streamerMids.filter((mid) => {
      const cached = pollState.cardInfos.get(mid);
      // A live nickname mismatch bypasses the normal card cache. Confirm the
      // current nickname against the stable MID before persisting anything.
      return liveNameChangedMids.has(mid) || !cached || cached.expiresAt <= now;
    });
    let refreshedCards = new Map<string, VtbCardInfo>();
    if (cardRefreshMids.length > 0) {
      try {
        refreshedCards = await getVtbCardInfos(cardRefreshMids, config.vtb);
        for (const mid of cardRefreshMids) {
          const previous = pollState.cardInfos.get(mid);
          const refreshed = refreshedCards.get(mid);
          // Keep the last known value when a refresh is partial, so a
          // temporary upstream response cannot erase the live-session baseline.
          pollState.cardInfos.set(mid, {
            fans: refreshed?.fans ?? previous?.fans,
            fanClub: refreshed?.fanClub ?? previous?.fanClub,
            guards: refreshed?.guards ?? previous?.guards,
            avatarUrl: refreshed?.avatarUrl ?? previous?.avatarUrl,
            expiresAt: now + cardCacheMs,
          });
        }
      } catch (error) {
        logger.warn("plugin", "vtb batch card request failed; cached fan counts will be reused", normalizeError(error));
      }
    }

    const renamed = findVtbNameChanges(
      uniqueStreamerSubscriptions.map((subscription) => subscription.streamer),
      refreshedCards,
    );
    if (renamed.length > 0) {
      await updateVtbSubscriptionNames(new Map(
        renamed.map((item) => [item.previousName, item.name]),
      ));
      const namesByMid = new Map(renamed.map((item) => [item.mid, item.name]));
      for (const subscription of uniqueStreamerSubscriptions) {
        const latestName = namesByMid.get(subscription.streamer.mid);
        if (!latestName) {
          continue;
        }
        subscription.streamer = await repository.upsertStreamer({
          ...subscription.streamer,
          name: latestName,
        });
      }
      logger.info("plugin", "vtb subscription names updated after polling detected changes", { renamed });
    }
    const cardInfos = new Map(
      streamerMids.map((mid) => [mid, {
        fans: pollState.cardInfos.get(mid)?.fans,
        fanClub: pollState.cardInfos.get(mid)?.fanClub,
        guards: pollState.cardInfos.get(mid)?.guards,
        avatarUrl: pollState.cardInfos.get(mid)?.avatarUrl,
      }]),
    );

    const dynamicPollSubscriptions = hasBilibiliCredential
      ? uniqueStreamerSubscriptions.filter((subscription) =>
          [...subscription.groups.values()].some((group) => group.dynamic),
        )
      : [];
    const dynamicSubscriptions = selectVtbDynamicPollBatch(
      dynamicPollSubscriptions,
      pollState,
      getVtbPollingIntervalMs(config.vtb.cron),
      config.vtb.dynamicPollMinutes * 60_000,
      pollState.dynamicRetryMids,
    );
    const dynamicTasks = startWithConcurrency(dynamicSubscriptions, config.vtb.dynamicConcurrency, async (subscription) => {
      try {
        const feed = await getVtbDynamics(subscription.streamer, config.vtb);
        if (pollState.dynamicRetryMids.has(subscription.streamer.mid)) {
          recoveredDynamicMids.add(subscription.streamer.mid);
        }
        return feed;
      } catch (error) {
        // Keep failed streamers at the front of the next poll batch. Otherwise
        // the rotation can move past a transient outage and the freshness
        // window can expire before this feed is queried again.
        pollState.dynamicRetryMids.add(subscription.streamer.mid);
        logger.warn("plugin", "vtb dynamic request failed; will retry", {
          streamer: subscription.streamer.name,
          error: normalizeError(error),
        });
        return undefined;
      }
    });
    const dynamicFeeds = new Map(
      dynamicSubscriptions.map((subscription, index) => [subscription.streamer.mid, dynamicTasks[index]]),
    );

    for (const { streamerName, groups, streamer } of uniqueStreamerSubscriptions) {
      try {
        const liveGroupEntries = [...groups.entries()].filter(([, group]) => group.live);
        const groupIds = liveGroupEntries.map(([, group]) => group.groupId);
        const atAllGroupIds = new Set(
          liveGroupEntries
            .filter(([, group]) => group.atAll)
            .map(([groupId]) => groupId),
        );
        const contributionGroupIds = [...groups.values()]
          .filter((group) => group.contribution)
          .map((group) => group.groupId);
        const cachedPush =
          pushCache.get(streamer.mid) ??
          Promise.all([
            Promise.resolve(liveInfos.get(streamer.mid)),
            Promise.resolve(cardInfos.get(streamer.mid)),
          ]).then(([live, card]) => {
            if (!live) {
              throw new Error(`Bilibili live API omitted streamer ${streamer.mid}`);
            }
            return {
              streamer,
              live,
              fans: card?.fans ?? live.fans,
              fanClub: card?.fanClub ?? live.fanClub,
              guards: card?.guards ?? live.guards,
              avatarUrl: card?.avatarUrl,
            };
          });
        pushCache.set(streamer.mid, cachedPush);
        const { live, fans, fanClub, guards, avatarUrl } = await cachedPush;
        let currentFans = fans;
        let currentFanClub = fanClub;
        let currentGuards = guards;
        let stats: VtbLiveStats = { fans: currentFans, fanClub: currentFanClub, guards: currentGuards };
        const session = await repository.getLiveSession(streamer.mid);
        const activeSession = session?.endedAt ? undefined : session;
        if (live.isLive && activeSession) {
          // Keep collecting events for the non-real-time live-end summary, but
          // pass an empty fan-out list when contribution notifications are
          // disabled for every group.
          if (groupIds.length > 0) {
            liveEventManager.start(streamer.mid, streamer.name, live.roomId ?? activeSession.roomId, activeSession.startedAt, contributionGroupIds);
          } else {
            liveEventManager.stop(streamer.mid);
          }
        }
        if (live.isLive && activeSession && !activeSession.startGuardSnapshot?.captured) {
          try {
            const startGuardSnapshot = live.roomId
              ? await getVtbGuardSnapshot(live.roomId, streamer.mid, config.vtb)
              : { ids: [], names: [], captured: false };
            await repository.captureLiveSessionStartGuards(streamer.mid, startGuardSnapshot);
            activeSession.startGuardSnapshot = startGuardSnapshot;
          } catch (error) {
            logger.warn("plugin", "vtb legacy live session guard baseline failed; live-end thanks will be omitted", normalizeError(error));
          }
        }
        const belongsToEndedSession = session?.endedAt !== undefined &&
          live.liveStartedAt !== undefined &&
          live.liveStartedAt <= session.endedAt;
        const undeliveredGroupIds = groupIds.filter(
          (groupId) => !activeSession?.deliveredGroupIds.includes(String(groupId)),
        );
        const isRecentLive = isVtbLiveStartRecent(
          live.liveStartedAt,
          config.vtb.cron,
          now,
          livePollInterruptedAt,
        );
        if (
          groupIds.length > 0 &&
          live.isLive &&
          !belongsToEndedSession &&
          (!activeSession ? isRecentLive : undeliveredGroupIds.length > 0)
        ) {
          if (!activeSession) {
            try {
              const freshStats = await getVtbLiveStats(streamer.mid, config.vtb);
              currentFans = freshStats.fans ?? currentFans;
              currentFanClub = freshStats.fanClub ?? currentFanClub;
              currentGuards = freshStats.guards ?? currentGuards;
              stats = { fans: currentFans, fanClub: currentFanClub, guards: currentGuards };
            } catch (error) {
              logger.warn("plugin", "vtb live-start stats refresh failed; using cached values", normalizeError(error));
            }
          }
          const imageFile = await resolveVtbNotificationImage(
            live.coverUrl ?? avatarUrl,
            config,
            logger,
            "live start",
            live.name,
          );
          const message = createVtbNotificationMessage(
            formatLiveMessage(live, currentFans, config.vtb.liveWebUrl),
            imageFile,
          );
          const deliveredGroups = await sendVtbGroupMessage(
            undeliveredGroupIds,
            message,
            gateway,
            logger,
            "live start",
            live.name,
            new Set(
              [...atAllGroupIds].filter((groupId) => undeliveredGroupIds.some((id) => String(id) === groupId)),
            ),
          );
          const deliveredGroupIds = deliveredGroups.map(String);
          if (activeSession) {
            await repository.recordLiveDelivery(streamer.mid, deliveredGroupIds);
          } else {
            let startGuardSnapshot;
            try {
              startGuardSnapshot = live.roomId
                ? await getVtbGuardSnapshot(live.roomId, streamer.mid, config.vtb)
                : { ids: [], names: [], captured: false };
            } catch (error) {
              logger.warn("plugin", "vtb start guard snapshot failed; live-end thanks will be omitted", normalizeError(error));
              startGuardSnapshot = { ids: [], names: [], captured: false };
            }
            if (startGuardSnapshot.captured) {
              currentGuards = startGuardSnapshot.ids.length;
              stats = { fans: currentFans, fanClub: currentFanClub, guards: currentGuards };
            }
            // Store an empty list as a pending delivery as well, so a failed
            // first send is retried even after the freshness window closes.
            // Reuse the same fallback timestamp for the session row and event
            // listener so contribution events always join this live session.
            const sessionStart = live.liveStartedAt ?? new Date();
            const sessionLive = live.liveStartedAt ? live : { ...live, liveStartedAt: sessionStart };
            await repository.startLiveSession(streamer, sessionLive, currentFans, deliveredGroupIds, stats, startGuardSnapshot);
            if (groupIds.length > 0) {
              liveEventManager.start(streamer.mid, streamer.name, sessionLive.roomId, sessionStart, contributionGroupIds);
            }
          }
          if (deliveredGroups.length > 0) {
            logger.info("plugin", "vtb live started notification sent", { streamer: live.name, groupIds: deliveredGroups });
          }
          if (deliveredGroups.length !== undeliveredGroupIds.length) {
            logger.warn("plugin", "vtb live start notification partially delivered; will retry failed groups", {
              streamer: live.name,
              groupIds: undeliveredGroupIds,
              deliveredGroups,
            });
          }
        } else if (groupIds.length > 0 && live.isLive && !activeSession && !belongsToEndedSession) {
          logger.info("plugin", "vtb live start notification skipped: live is older than the freshness window", {
            streamer: live.name,
            liveStartedAt: live.liveStartedAt,
          });
        } else if (groupIds.length > 0 && !live.isLive && session) {
          liveEventManager.stop(streamer.mid);
          await liveEventManager.flush(streamer.mid);
          await flushContributionBatches(streamer.mid, session.startedAt);
          const endedAt = session.endedAt ?? new Date(now);
          let endFans = session.endFans ?? currentFans;
          let endFanClub = session.endFanClub ?? currentFanClub;
          let endGuards = session.endGuards ?? currentGuards;
          let endGuardSnapshot = session.endGuardSnapshot;
          if (!session.endedAt) {
            try {
              const freshStats = await getVtbLiveStats(streamer.mid, config.vtb);
              currentFans = freshStats.fans ?? currentFans;
              currentFanClub = freshStats.fanClub ?? currentFanClub;
              currentGuards = freshStats.guards ?? currentGuards;
              stats = { fans: currentFans, fanClub: currentFanClub, guards: currentGuards };
              endFans = currentFans;
              endFanClub = currentFanClub;
              endGuards = currentGuards;
            } catch (error) {
              logger.warn("plugin", "vtb live-end stats refresh failed; using cached values", normalizeError(error));
            }
            try {
              const startGuardSnapshot = session.startGuardSnapshot;
              const roomId = live.roomId ?? session.roomId;
              endGuardSnapshot = startGuardSnapshot?.captured && roomId
                ? await getVtbGuardSnapshot(roomId, streamer.mid, config.vtb, {
                    knownIds: new Set(startGuardSnapshot.ids),
                  })
                : { ids: [], names: [], captured: false };
              if (endGuardSnapshot.captured) {
                endGuards = endGuardSnapshot.ids.length;
                stats = { fans: currentFans, fanClub: currentFanClub, guards: endGuards };
              }
            } catch (error) {
              logger.warn("plugin", "vtb end guard snapshot failed; live-end thanks will be omitted", normalizeError(error));
              endGuardSnapshot = { ids: [], names: [], captured: false };
            }
            await repository.markLiveSessionEnded(streamer.mid, endFans, endedAt, stats, endGuardSnapshot);
          }
          // Only groups that received this session's live-start notification
          // should receive its live-end notification. A group subscribing after
          // the streamer went offline must not get a stale live-end message.
          const undeliveredEndGroupIds = getUndeliveredVtbLiveEndGroupIds(
            groupIds,
            session.deliveredGroupIds,
            session.endDeliveredGroupIds,
          );
          if (undeliveredEndGroupIds.length > 0) {
            const contributionSummary = await repository.getLiveContributionSummary(streamer.mid, session.startedAt)
              .catch((error) => {
                logger.warn("plugin", "vtb contribution summary unavailable; sending live-end message without it", normalizeError(error));
                return { guardRenewals: [], guardActivations: [], topGifts: [] };
              });
            const message = createVtbNotificationMessage(
              formatOfflineMessage(
                live.name,
                session.startedAt,
                endedAt,
                session.startFans,
                endFans,
                session.roomId,
                config.vtb.liveWebUrl,
                { fanClub: session.startFanClub, guards: session.startGuards },
                { fanClub: endFanClub, guards: endGuards },
                getVtbNewGuardContributions(session.startGuardSnapshot, endGuardSnapshot),
                contributionSummary,
              ),
            );
            const deliveredGroups = await sendVtbGroupMessage(
              undeliveredEndGroupIds,
              message,
              gateway,
              logger,
              "live end",
              live.name,
            );
            await repository.recordLiveEndDelivery(streamer.mid, deliveredGroups.map(String));
            logger.info("plugin", "vtb live ended notification sent", { streamer: live.name, groupIds: deliveredGroups });
          }
        }

        const feed = await dynamicFeeds.get(streamer.mid);
        if (!feed) {
          continue;
        }
        const dynamicGroupEntries = [...groups.entries()].filter(([, group]) => group.dynamic);
        const dynamicGroupIds = dynamicGroupEntries.map(([, group]) => group.groupId);
        if (dynamicGroupIds.length === 0) {
          continue;
        }
        const dynamicAtAllGroupIds = new Set(
          dynamicGroupEntries
            .filter(([, group]) => group.dynamicAtAll)
            .map(([groupId]) => groupId),
        );
        const dynamicItems = [...feed.items].sort(
          (left, right) => left.publishedAt.getTime() - right.publishedAt.getTime(),
        );
        if (dynamicItems.length === 0) {
          logger.debug("plugin", "vtb dynamic poll skipped: feed contains no deliverable item", {
            streamer: streamer.name,
          });
          continue;
        }
        let dynamicState = await repository.getDynamicDeliveryState(streamer.mid);

        const deliverDynamicItem = async (
          dynamic: typeof dynamicItems[number],
          dynamicKey: string,
          alreadyDeliveredGroupIds: readonly string[] = [],
        ) => {
          await repository.prepareDynamicDeliveries(
            streamer.mid,
            dynamicKey,
            dynamic.publishedAt,
            dynamicGroupIds,
            alreadyDeliveredGroupIds,
          );
          // Persist the queue before any network/media work. If that work
          // fails, the next poll still knows exactly which dynamic is pending.
          await repository.syncDynamicDeliveryState(streamer.mid, dynamicKey, dynamic.publishedAt);
          const pendingGroupIds = await repository.getUndeliveredDynamicGroups(
            streamer.mid,
            dynamicKey,
            dynamicGroupIds,
          );
          const claimedGroupIds = await repository.claimDynamicDeliveries(
            streamer.mid,
            dynamicKey,
            pendingGroupIds,
          );
          if (claimedGroupIds.length === 0) return [] as string[];
          const dynamicImageFiles = await resolveVtbNotificationImages(
            dynamic.imageUrls ?? [],
            config,
            logger,
            "dynamic",
            streamer.name,
          );
          const imageFiles = dynamicImageFiles.length > 0
            ? dynamicImageFiles
            : [await resolveVtbNotificationImage(
                feed.avatarUrl,
                config,
                logger,
                "dynamic",
                streamer.name,
              )].filter((file): file is string => file !== undefined);
          const message = createVtbNotificationMessage(
            formatDynamicMessage(dynamic, config.vtb.webUrl),
            imageFiles,
          );
          const deliveredGroups = await sendVtbGroupMessage(
            claimedGroupIds,
            message,
            gateway,
            logger,
            "dynamic",
            streamer.name,
            new Set(
              [...dynamicAtAllGroupIds].filter((groupId) =>
                claimedGroupIds.some((id) => String(id) === groupId),
              ),
            ),
          );
          await repository.recordDynamicDeliveryForKey(streamer.mid, dynamicKey, deliveredGroups.map(String));
          await repository.syncDynamicDeliveryState(streamer.mid, dynamicKey, dynamic.publishedAt);
          logger.info("plugin", "vtb dynamic notification sent", {
            streamer: streamer.name,
            groupIds: deliveredGroups,
            pendingGroupIds: claimedGroupIds.filter((groupId) => !deliveredGroups.map(String).includes(String(groupId))),
            dynamics: 1,
          });
          return deliveredGroups.map(String);
        };

        const recoveredAfterDynamicRetry = recoveredDynamicMids.has(streamer.mid);
        const statePublishedAt = dynamicState?.publishedAt.getTime();
        const candidateDynamics = dynamicItems.filter((dynamic) => {
          const dynamicKey = getVtbDynamicKey(dynamic);
          if (!dynamicState) {
            return isVtbInitialDynamicRecent(dynamic.publishedAt, now);
          }
          if (dynamicState.dynamicKey === dynamicKey) {
            return true;
          }
          return dynamic.publishedAt.getTime() > (statePublishedAt ?? -Infinity);
        });

        // Deliver oldest first so a burst of posts cannot hide intermediate
        // dynamics behind the newest feed item. A partial send stops the queue
        // at that item and is retried on the next poll.
        for (const dynamic of candidateDynamics) {
          const dynamicKey = getVtbDynamicKey(dynamic);
          const isCurrentDynamic = dynamicState?.dynamicKey === dynamicKey ||
            (!dynamicState?.dynamicKey && dynamicState?.publishedAt.getTime() === dynamic.publishedAt.getTime());
          const isNewDynamic = !isCurrentDynamic;
          const isRecent = now - dynamic.publishedAt.getTime() <
            config.vtb.dynamicPollMinutes * 60_000 + getVtbPollingIntervalMs(config.vtb.cron);
          const isInitialDynamicRecent = dynamicState !== undefined || isVtbInitialDynamicRecent(dynamic.publishedAt, now);
          const isLivePromotion = isVtbLivePromotion(dynamic, config.vtb.liveWebUrl);
          const deliveredGroupIds = isCurrentDynamic ? dynamicState!.deliveredGroupIds : [];
          const hasPendingDynamicDelivery = isCurrentDynamic &&
            !deliveredGroupIds.includes(ALL_GROUPS_DELIVERED_MARKER);

          if ((
            (shouldDeliverVtbDynamic({
              isNewDynamic,
              hasPersistedState: dynamicState !== undefined,
              isRecent,
              recoveredAfterRetry: recoveredAfterDynamicRetry,
            }) && isInitialDynamicRecent) ||
            hasPendingDynamicDelivery
          ) && !isLivePromotion) {
            await deliverDynamicItem(dynamic, dynamicKey, deliveredGroupIds);
            dynamicState = await repository.getDynamicDeliveryState(streamer.mid);
            const pendingGroupIds = await repository.getUndeliveredDynamicGroups(
              streamer.mid,
              dynamicKey,
              dynamicGroupIds,
            );
            if (pendingGroupIds.length > 0) {
              break;
            }
          } else if (isNewDynamic) {
            // Mark stale and live-promotion dynamics as seen so they are never retried.
            await repository.startDynamicDelivery(streamer.mid, dynamic.publishedAt, [ALL_GROUPS_DELIVERED_MARKER], dynamicKey);
            dynamicState = await repository.getDynamicDeliveryState(streamer.mid);
            if (isLivePromotion) {
              logger.info("plugin", "vtb dynamic notification skipped: live promotion", {
                streamer: streamer.name,
              });
            }
          }
        }
      } catch (error) {
        logger.error("plugin", "vtb subscription poll failed", { streamerName, error: normalizeError(error) });
      }
    }
  } finally {
    for (const mid of recoveredDynamicMids) {
      pollState.dynamicRetryMids.delete(mid);
    }
    pushCache.clear();
  }
};

export const selectVtbDynamicPollBatch = (
  subscriptions: readonly VtbResolvedSubscription[],
  pollState: VtbPollState,
  livePollIntervalMs: number,
  dynamicPollIntervalMs: number,
  retryMids: ReadonlySet<string> = new Set(),
) => {
  if (subscriptions.length === 0) {
    pollState.dynamicCursor = 0;
    return [];
  }

  const pollsPerCycle = Math.max(1, Math.ceil(dynamicPollIntervalMs / livePollIntervalMs));
  const batchSize = Math.max(1, Math.ceil(subscriptions.length / pollsPerCycle));
  const retryBatch = subscriptions.filter((subscription) =>
    retryMids.has(subscription.streamer.mid),
  );
  const prioritized = retryBatch.slice(0, batchSize);
  const prioritizedSet = new Set(prioritized);
  const remaining = subscriptions.filter((subscription) => !prioritizedSet.has(subscription));
  const remainingBatchSize = Math.max(0, batchSize - prioritized.length);
  const cursor = pollState.dynamicCursor % subscriptions.length;
  const batch = [...prioritized, ...Array.from(
    { length: Math.min(remainingBatchSize, remaining.length) },
    (_, index) => remaining[(cursor + index) % remaining.length],
  )];
  pollState.dynamicCursor = (cursor + batch.length) % subscriptions.length;
  return batch;
};

const mergeVtbSubscriptionsByMid = (
  subscriptions: readonly VtbResolvedSubscription[],
): VtbResolvedSubscription[] => {
  const merged = new Map<string, VtbResolvedSubscription>();
  for (const subscription of subscriptions) {
    const existing = merged.get(subscription.streamer.mid);
    if (!existing) {
      merged.set(subscription.streamer.mid, {
        ...subscription,
        groups: new Map(subscription.groups),
      });
      continue;
    }

    for (const [groupId, group] of subscription.groups) {
      const previous = existing.groups.get(groupId);
      existing.groups.set(groupId, {
        groupId: previous?.groupId ?? group.groupId,
        live: previous?.live === true || group.live,
        atAll: previous?.atAll === true || group.atAll,
        dynamic: previous?.dynamic === true || group.dynamic,
        dynamicAtAll: previous?.dynamicAtAll === true || group.dynamicAtAll,
        contribution: previous?.contribution === true || group.contribution,
      });
    }
  }
  return [...merged.values()];
};

const sendVtbGroupMessage = async (
  groupIds: readonly (string | number)[],
  message: unknown,
  gateway: Gateway,
  logger: Logger,
  kind: "live start" | "live end" | "dynamic" | "contribution",
  streamer: string,
  atAllGroupIds: ReadonlySet<string> = new Set(),
) => {
  const results = await settleWithConcurrency(
    groupIds,
    5,
    async (groupId) => {
      const shouldMentionAll =
        atAllGroupIds.has(String(groupId)) && await gateway.canMentionAllGroupMembers(groupId);
      return gateway.sendGroupMessageWithoutRetry(
        groupId,
        shouldMentionAll ? prependVtbAtAllMention(message) : message,
      );
    },
  );
  const deliveredGroups: Array<string | number> = [];
  for (const [index, result] of results.entries()) {
    const groupId = groupIds[index];
    if (result.status === "fulfilled") {
      deliveredGroups.push(groupId);
      continue;
    }

    logGroupDeliveryFailure(logger, "vtb notification delivery failed", {
      kind,
      streamer,
      groupId,
    }, result.reason);
  }
  return deliveredGroups;
};

const resolveVtbNotificationImage = async (
  imageUrl: string | undefined,
  config: MizConfig,
  logger: Logger,
  kind: "live start" | "dynamic",
  streamer: string,
) => {
  try {
    return await getVtbImageFile(imageUrl, config.vtb);
  } catch (error) {
    logger.warn("plugin", "vtb notification image unavailable; sending text only", {
      kind,
      streamer,
      error: normalizeError(error),
    });
    return undefined;
  }
};

/** Enrich live contribution events whose protocol payload only contains a UID. */
export const resolveVtbContributionUserName = async (
  event: VtbLiveEventNotification,
  config: VtbConfig,
  logger: Logger,
): Promise<VtbLiveEventNotification> => {
  if (event.kind !== "red-packet" || event.userName === "red-packet" ||
    event.userName !== event.userId || !/^\d+$/.test(event.userId)) {
    return event;
  }

  try {
    const card = await getVtbCardInfo(event.userId, config);
    const userName = card.name?.trim();
    return userName ? { ...event, userName } : event;
  } catch (error) {
    logger.debug("plugin", "vtb contribution user-name lookup failed; using UID", {
      userId: event.userId,
      error: normalizeError(error),
    });
    return event;
  }
};

export const formatContributionMessage = (event: VtbLiveEventNotification, liveWebUrl: string) => {
  const room = `【${event.streamerName}】直播间`;
  const roomUrl = formatVtbEventRoomUrl(event.roomId, liveWebUrl);
  if (event.kind === "red-packet") {
    const details = [
      event.amount > 0 ? `价值 ${formatVtbBattery(event.amount)}` : "",
      event.count > 1 ? `${event.count} 份` : "",
    ].filter(Boolean).join(" · ");
    return [
      `🧧 ${room}掉红包啦！`,
      "",
      `${event.userName === "red-packet" ? "直播间红包" : `${event.userName} 发起的红包`}${details ? `（${details}）` : ""}来啦！`,
      "",
      `手速快一点，进直播间抢：${event.itemName || "直播间红包"}`,
      ...(roomUrl ? ["", `🔗 ${roomUrl}`] : []),
    ].join("\n");
  }
  if (event.kind === "guard-activation" || event.kind === "guard-renewal") {
    const role = event.roleName || "大航海成员";
    if (event.kind === "guard-renewal") {
      const renewal = event.roleName ? `续费成为${role}` : "续费大航海成员";
      return [
        `🔁 ${room}收到续费啦！`,
        "",
        `${event.userName} ${renewal}，感谢继续陪伴！`,
        "",
        "续费成功！大航海继续续航～感谢陪我一路整活，接着玩！",
        ...(roomUrl ? ["", `🔗 ${roomUrl}`] : []),
      ].join("\n");
    }
    return [
      `⚓ ${room}迎来新${role}！`,
      "",
      `${event.userName} 加入${event.streamerName}的大航海，成为${role}，感谢支持！`,
      "",
      "欢迎加入大航海！从今天起就是自己人啦～陪我继续把直播间玩起来！",
      ...(roomUrl ? ["", `🔗 ${roomUrl}`] : []),
    ].join("\n");
  }
  const gift = event.itemName || "礼物";
  return [
    `🎁 ${room}礼物来啦！`,
    "",
    `${event.userName} 送来：${gift} ×${event.count}`,
    `这波投喂折合：${formatVtbBattery(event.amount)}`,
    "",
    "哇！老板大气，主播我收到啦～能量条继续充能中！",
    ...(roomUrl ? ["", `🔗 ${roomUrl}`] : []),
  ].join("\n");
};

const formatVtbEventRoomUrl = (roomId: string | undefined, liveWebUrl: string) =>
  roomId && liveWebUrl ? `${liveWebUrl.replace(/\/+$/, "")}/${roomId}` : "";

const resolveVtbNotificationImages = async (
  imageUrls: readonly string[],
  config: MizConfig,
  logger: Logger,
  kind: "live start" | "dynamic",
  streamer: string,
) => {
  const uniqueUrls = [...new Set(imageUrls)];
  const files = await Promise.all(uniqueUrls.map((imageUrl) => resolveVtbNotificationImage(
    imageUrl,
    config,
    logger,
    kind,
    streamer,
  )));
  return files.filter((file): file is string => file !== undefined);
};

const getVtbPollingIntervalMs = (cronExpression: string) => {
  const cached = vtbPollingIntervalCache.get(cronExpression);
  if (cached !== undefined) {
    return cached;
  }

  try {
    // Let node-cron evaluate the full expression instead of assuming the
    // first field is a simple `*/N` minute interval. This keeps freshness
    // windows and dynamic rotation correct for hourly/daily schedules too.
    const task = cron.createTask(cronExpression, () => undefined);
    try {
      const [nextRun, followingRun] = task.getNextRuns(2);
      const intervalMs = followingRun && nextRun
        ? followingRun.getTime() - nextRun.getTime()
        : undefined;
      if (intervalMs && Number.isFinite(intervalMs) && intervalMs > 0) {
        vtbPollingIntervalCache.set(cronExpression, intervalMs);
        return intervalMs;
      }
    } finally {
      task.destroy();
    }
  } catch {
    // The caller already validates cron expressions; keep a safe fallback for
    // direct helper use or an unexpected parser edge case.
  }

  const minuteInterval = /^\*\/(\d+) \* \* \* \*$/.exec(cronExpression)?.[1];
  const fallback = Math.max(1, minuteInterval ? Number(minuteInterval) : 3) * 60_000;
  vtbPollingIntervalCache.set(cronExpression, fallback);
  return fallback;
};

export const isVtbLivePromotion = (dynamic: Pick<VtbDynamicFeed["items"][number], "title" | "description" | "link">, liveWebUrl: string) => {
  const normalizedBase = liveWebUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!normalizedBase) {
    return false;
  }
  return [dynamic.title, dynamic.description, dynamic.link]
    .some((value) => value.toLowerCase().includes(normalizedBase));
};

/**
 * Cron dispatch and upstream requests have normal timing jitter.  Keep a
 * bounded grace period so a stream opened just after the previous poll is not
 * discarded merely because this poll begins a few seconds late.  Some live
 * API responses also omit live_time; while the stream is reported live, that
 * must not suppress its first notification.
 */
export const isVtbLiveStartRecent = (
  liveStartedAt: Date | undefined,
  cronExpression: string,
  nowMs: number,
  livePollInterruptedAt?: number,
) =>
  liveStartedAt === undefined ||
  (liveStartedAt.getTime() <= nowMs + 5 * 60_000 && (
    nowMs - liveStartedAt.getTime() < getVtbPollingIntervalMs(cronExpression) + 60_000 ||
    (livePollInterruptedAt !== undefined &&
      liveStartedAt.getTime() >= livePollInterruptedAt - getVtbPollingIntervalMs(cronExpression) - 60_000)
  ));

const startNewsTask = (config: MizConfig, gateway: Gateway, logger: Logger): TaskRuntime => {
  if (!config.news.enabled) {
    logger.info("plugin", "news task disabled: config switch is off");
    return createNoopTask();
  }

  if (config.news.groupIds.length === 0) {
    logger.info("plugin", "news task disabled: no configured groups");
    return createNoopTask();
  }

  if (!config.news.apiUrl) {
    logger.warn("plugin", "news task disabled: API URL is missing");
    return createNoopTask();
  }

  const cronExpression = config.news.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "news task disabled: invalid cron expression", { cronExpression });
    return createNoopTask();
  }

  const runTask = async () => {
    await pushNewsToConfiguredGroups(config, gateway, logger);
  };

  logger.info("plugin", "news task started", {
    cronExpression,
    groups: config.news.groupIds.length,
  });

  return createExclusiveCronTask({
    cronExpression,
    taskName: "news task",
    logger,
    run: runTask,
    skippedMessage: "news task skipped: previous run is still active",
    failureMessage: "news task failed",
    shutdownFailureMessage: "news task ended with an error during shutdown",
  });
};

const pushNewsToConfiguredGroups = async (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
) => {
  const latestNews = await fetchFinanceNews(config.news.apiUrl);
  const groupIds = Array.from(
    new Map(config.news.groupIds.map((groupId) => [String(groupId), groupId])).values(),
  );
  const results = await settleWithConcurrency(groupIds, 5, async (groupId) => {
    const news = await deliverUnsentNews(
      config,
      config.news.apiUrl,
      `group:${groupId}`,
      async (items) => {
        await gateway.sendGroupMessageWithoutRetry(groupId, formatScheduledNewsItems(items).join("\n\n"));
      },
      latestNews,
    );
    return news.length;
  });
  const sentCounts = results.map((result, index) => {
    if (result.status === "fulfilled") {
      return result.value;
    }

    logGroupDeliveryFailure(logger, "news delivery failed", {
      groupId: groupIds[index],
    }, result.reason);
    return 0;
  });
  const sentNewsCount = sentCounts.reduce((total, count) => total + count, 0);

  if (sentNewsCount === 0) {
    logger.info("plugin", "news task found no updates", { groups: groupIds.length });
    return;
  }

  logger.info("plugin", "news task sent updates", {
    groups: groupIds.length,
    news: sentNewsCount,
  });
};

const startWallpaperTask = (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
): TaskRuntime => {
  if (!config.wallpaper.enabled) {
    logger.info("plugin", "wallpaper task disabled: config switch is off");
    return createNoopTask();
  }

  if (!config.wallpaper.apiUrl || !config.wallpaper.imageBaseUrl) {
    logger.warn("plugin", "wallpaper task disabled: API URL or image base URL is missing");
    return createNoopTask();
  }

  const cronExpression = config.wallpaper.cron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "wallpaper task disabled: invalid cron expression", {
      cronExpression,
    });
    return createNoopTask();
  }

  const runTask = async () => {
    await sendDailyWallpaper(config, gateway, logger);
  };

  void getDailyWallpaper(config.wallpaper.apiUrl, config.wallpaper.imageBaseUrl).catch((error) => {
    logger.warn("plugin", "wallpaper cache warmup failed; scheduled task will retry", normalizeError(error));
  });
  void gateway.getGroupList().catch((error) => {
    logger.warn("plugin", "wallpaper group list warmup failed; scheduled task will retry", normalizeError(error));
  });

  logger.info("plugin", "wallpaper task started", { cronExpression });

  return createExclusiveCronTask({
    cronExpression,
    taskName: "wallpaper task",
    logger,
    run: runTask,
    skippedMessage: "wallpaper task skipped: previous run is still active",
    failureMessage: "wallpaper task failed",
    shutdownFailureMessage: "wallpaper task ended with an error during shutdown",
  });
};

const sendDailyWallpaper = async (config: MizConfig, gateway: Gateway, logger: Logger) => {
  const wallpaper = await getDailyWallpaper(
    config.wallpaper.apiUrl,
    config.wallpaper.imageBaseUrl,
  );
  const groupIds = getGroupIds(await gateway.getGroupList());

  if (groupIds.length === 0) {
    logger.warn("plugin", "wallpaper task skipped: no groups found");
    return;
  }

  const { sendIntervalMs, sendJitterMs } = config.wallpaper;
  const deliveryStartedAt = Date.now();
  let sentCount = 0;
  logger.info("plugin", "wallpaper task delivery started", {
    groups: groupIds.length,
    sendIntervalMs,
    sendJitterMs,
  });

  // Deliver strictly one group at a time. The pause starts after the previous
  // send completes, so slow API calls never overlap with the next group.
  for (const [index, groupId] of groupIds.entries()) {
    if (index > 0) {
      await wait(getWallpaperSendDelayMs(sendIntervalMs, sendJitterMs));
    }

    try {
      await gateway.sendGroupMessageWithoutRetry(groupId, createWallpaperMessage(wallpaper));
      sentCount += 1;
      logger.info("plugin", "daily wallpaper sent", { groupId, wallpaperId: wallpaper.id });
    } catch (error) {
      logGroupDeliveryFailure(logger, "daily wallpaper delivery failed", {
        groupId,
      }, error);
    }
  }

  logger.info("plugin", "wallpaper task delivery completed", {
    groups: groupIds.length,
    sent: sentCount,
    failed: groupIds.length - sentCount,
    wallpaperId: wallpaper.id,
    durationMs: Date.now() - deliveryStartedAt,
  });
};

const hasFf14BatchSellAlerts = (ff14: MizConfig["ff14"]) =>
  ff14.batchQueries.some((query) => query.alertEnabled);

const startFf14PriceAlertTask = (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
): TaskRuntime => {
  if (!config.ff14.priceAlertEnabled && !hasFf14BatchSellAlerts(config.ff14)) {
    logger.info("plugin", "ff14 alert task disabled: price alerts and batch sell alerts are both off");
    return createNoopTask();
  }

  if (!config.ff14.itemSearchApiUrl || !config.ff14.marketApiUrl) {
    logger.warn("plugin", "ff14 price alert task disabled: required API URLs are missing");
    return createNoopTask();
  }

  const cronExpression = config.ff14.priceAlertCron;
  if (!cron.validate(cronExpression)) {
    logger.warn("plugin", "ff14 price alert task disabled: invalid cron expression", {
      cronExpression,
    });
    return createNoopTask();
  }

  let pollingConfig = config;
  const runTask = async () => {
    if (pollingConfig.ff14.priceAlerts.length > 0) {
      await runFf14PriceAlerts(pollingConfig, gateway, logger);
    }
    if (hasFf14BatchSellAlerts(pollingConfig.ff14)) {
      await runFf14BatchSellAlerts(pollingConfig, gateway, logger);
    }
  };

  logger.info("plugin", "ff14 alert task started", {
    cronExpression,
    alerts: config.ff14.priceAlerts.length,
    batchSellAlerts: config.ff14.batchQueries.filter((query) => query.alertEnabled).length,
  });

  const task = createExclusiveCronTask({
    cronExpression,
    taskName: "ff14 price alert task",
    logger,
    run: runTask,
    skippedMessage: "ff14 price alert task skipped: previous run is still active",
    failureMessage: "ff14 price alert task failed",
    shutdownFailureMessage: "ff14 price alert task ended with an error during shutdown",
  });
  const detachAlertListener = onFf14AlertChange((alerts) => {
    pollingConfig = {
      ...pollingConfig,
      ff14: { ...pollingConfig.ff14, priceAlerts: [...alerts] },
    };
    logger.info("plugin", "ff14 runtime price alerts refreshed", { alerts: alerts.length });
    task.trigger();
  });
  return {
    stop: async () => {
      detachAlertListener();
      await task.stop();
    },
  };
};

const runFf14PriceAlerts = async (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
) => {
  const itemStore = await getVtbRepository(config);
  const disabledAlertKeys = new Set(
    (await itemStore.listDisabledFf14PriceAlerts()).map((alert) =>
      createFf14PriceAlertKey(alert.groupId, alert.itemName)),
  );
  for (const alert of config.ff14.priceAlerts) {
    try {
      if (disabledAlertKeys.has(createFf14PriceAlertKey(alert.groupId, alert.itemName))) {
        logger.info("plugin", "ff14 price alert skipped: disabled for group", alert);
        continue;
      }

      const result = await queryFf14Market({
        regionKey: alert.region,
        itemName: alert.itemName,
        itemSearchApiUrl: config.ff14.itemSearchApiUrl,
        marketApiUrl: config.ff14.marketApiUrl,
        proxyUrl: config.network.proxyUrl,
        maxListingCount: config.ff14.maxListingCount,
        itemStore,
      });

      if (!result) {
        logger.warn("plugin", "ff14 price alert item not found", alert);
        continue;
      }

      const lowestPrice = getLowestMarketPrice(result.market);
      if (lowestPrice === undefined) {
        logger.warn("plugin", "ff14 price alert skipped: no market price", alert);
        continue;
      }

      if (lowestPrice > alert.minimumPrice) {
        logger.info("plugin", "ff14 price alert skipped: price above threshold", {
          ...alert,
          lowestPrice,
        });
        continue;
      }

      const listingKeys = getFf14LowPriceListingKeys(result.market, alert.minimumPrice);
      const deliveredListingKeys = new Set(
        await itemStore.listDeliveredFf14PriceAlertListingKeys(
          alert.groupId,
          alert.region,
          result.item.ID,
          listingKeys,
        ),
      );
      const newListingKeys = listingKeys.filter((listingKey) => !deliveredListingKeys.has(listingKey));
      if (newListingKeys.length === 0) {
        logger.info("plugin", "ff14 price alert skipped: low-price listings already delivered", {
          ...alert,
          lowestPrice,
          listingCount: listingKeys.length,
        });
        continue;
      }

      await gateway.sendForwardMessage(
        {
          text: "",
          groupId: alert.groupId,
          raw: {},
        },
        formatFf14MarketMessages({
          ...result,
          maxListingCount: config.ff14.maxListingCount,
          minimumPrice: alert.minimumPrice,
        }),
        {
          title: `🪙 FF14 低价提醒 · ${result.item.Name}`,
          source: "miz ff14",
          summary: `${FF14_REGION_NAMES[alert.region]} · 好价出现，已到 ${alert.minimumPrice.toLocaleString("zh-CN")} gil 以下`,
        },
      );

      // The forwarded market message is the alert itself. Persist immediately
      // after it succeeds so a secondary mention failure cannot make the same
      // listings appear as a new alert during the next scheduled run.
      await itemStore.recordFf14PriceAlertDeliveries(
        alert.groupId,
        alert.region,
        result.item.ID,
        newListingKeys,
      );

      if (alert.priceAlertAtUserIds.length > 0) {
        await gateway.sendGroupMessage(
          alert.groupId,
          createFf14PriceAlertMentionMessage(alert.priceAlertAtUserIds),
        );
      }

      logger.info("plugin", "ff14 price alert sent", {
        ...alert,
        lowestPrice,
        newListingCount: newListingKeys.length,
      });
    } catch (error) {
      logGroupDeliveryFailure(logger, "ff14 price alert failed", {
        alert,
      }, error);
    }
  }

  // Refreshes happen while processing alerts above. Cleaning afterwards keeps
  // a still-visible listing alive even if the service was stopped for longer
  // than the retention window.
  const cleanupResult = await itemStore.cleanupExpiredFf14PriceAlertDeliveries(
    new Date(Date.now() - FF14_PRICE_ALERT_DELIVERY_RETENTION_MS),
  );
  if (cleanupResult.count > 0) {
    logger.info("plugin", "expired ff14 price alert deliveries cleaned up", {
      count: cleanupResult.count,
    });
  }
};

/** 批量查价的售卖提醒：价位变了才推送，同一个价位只提醒一次。 */
const runFf14BatchSellAlerts = async (
  config: MizConfig,
  gateway: Gateway,
  logger: Logger,
) => {
  const itemStore = await getVtbRepository(config);
  for (const batch of config.ff14.batchQueries) {
    if (!batch.alertEnabled) {
      continue;
    }

    const sellPrice = batch.sellPrice;
    if (sellPrice === undefined) {
      logger.warn("plugin", "ff14 batch sell alert skipped: sell line is missing", {
        groupId: batch.groupId,
        region: batch.region,
      });
      continue;
    }

    try {
      const result = await queryFf14Batch({
        regionKey: batch.region,
        itemNames: batch.itemNames,
        sellPrice,
        sampleSize: config.ff14.batchSampleSize,
        itemSearchApiUrl: config.ff14.itemSearchApiUrl,
        marketApiUrl: config.ff14.marketApiUrl,
        proxyUrl: config.network.proxyUrl,
        maxListingCount: config.ff14.maxListingCount,
        itemStore,
      });

      const itemIds = result.items.flatMap((item) =>
        item.status === "ready" && item.item !== undefined ? [item.item.ID] : []);
      if (itemIds.length === 0) {
        logger.info("plugin", "ff14 batch sell alert skipped: no market data", {
          groupId: batch.groupId,
          region: batch.region,
        });
        continue;
      }

      const notifiedPrices = new Map(
        (await itemStore.listFf14BatchAlertStates(batch.groupId, batch.region, itemIds))
          .map((state) => [state.itemId, state.notifiedPrice]),
      );
      const alertItems = selectFf14BatchAlertItems(result, notifiedPrices);
      if (alertItems.length === 0) {
        logger.info("plugin", "ff14 batch sell alert skipped: prices unchanged", {
          groupId: batch.groupId,
          region: batch.region,
          items: itemIds.length,
        });
        continue;
      }

      await gateway.sendForwardMessage(
        { text: "", groupId: batch.groupId, raw: {} },
        formatFf14BatchAlertMessages({ ...result, items: alertItems }),
        {
          title: "🪙 FF14 售卖提醒",
          source: "miz ff14",
          summary: `${alertItems.length} 个商品值得上线`,
        },
      );

      // 转发成功就先记下价位：即使后面的 at 失败，同一价位也不会重复提醒。
      await itemStore.recordFf14BatchAlertStates(
        batch.groupId,
        batch.region,
        alertItems.flatMap((item) => item.item === undefined || item.referencePrice === undefined
          ? []
          : [{ itemId: item.item.ID, notifiedPrice: item.referencePrice }]),
      );

      if (batch.alertAtUserIds.length > 0) {
        await gateway.sendGroupMessage(
          batch.groupId,
          createFf14PriceAlertMentionMessage(batch.alertAtUserIds, FF14_BATCH_SELL_ALERT_MENTION),
        );
      }

      logger.info("plugin", "ff14 batch sell alert sent", {
        groupId: batch.groupId,
        region: batch.region,
        sellPrice,
        items: alertItems.map((item) => `${item.itemName}:${item.referencePrice ?? 0}`),
      });
    } catch (error) {
      logGroupDeliveryFailure(logger, "ff14 batch sell alert failed", {
        groupId: batch.groupId,
        region: batch.region,
      }, error);
    }
  }
};

const createNoopTask = (): TaskRuntime => ({
  stop: async () => {},
});

const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const hasVtbApiEndpoints = (config: MizConfig["vtb"]) =>
  Boolean(
    config.userApiUrl &&
    config.cardApiUrl &&
    config.liveApiUrl &&
    config.webUrl &&
    config.liveWebUrl
  );

const hasVtbLiveApiEndpoints = (config: MizConfig["vtb"]) =>
  Boolean(config.userApiUrl && config.liveApiUrl && config.webUrl && config.liveWebUrl);

const normalizeError = serializeError;

const logGroupDeliveryFailure = (
  logger: Logger,
  message: string,
  metadata: Record<string, unknown>,
  error: unknown,
) => {
  if (isGroupMessageUnavailableError(error)) {
    return;
  }
  logger.error("plugin", message, { ...metadata, error: normalizeError(error) });
};
