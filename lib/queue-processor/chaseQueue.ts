import { type Job, Worker } from "bullmq"
import dayjs from "dayjs"
import type { HistoricalData, Order } from "kiteconnect"
import { generateSignal, getEmaCalculatedInPreviousSlot } from "../chaseSignal"
import {
  CHASE_STATUS,
  CHASE_STATUS_ID,
  CHASE_STRATEGY,
  NIFTY_SPOT_INSTRUMENT,
  ORDER_STATUS,
  STRATEGIES,
  TRANSACTION_TYPE,
} from "../constants"
import {
  getChaseStatus,
  getEmaByDate,
  getLatestEma,
  getSubscribeChaseJob,
  insertChaseLog,
  insertEma,
  updateChaseStatus,
} from "../drizzleDbUtils"
import {
  calculate40EMA,
  calculateEma,
  getFnOExpiries,
  getKiteInstance,
  getNetPositionQty,
  getPreviousTradingDay,
  exitSyntheticFuturesOrder,
  placeKiteOrder,
  placeSL,
  placeSyntheticFuturesOrder,
  rollOverSyntheticFutures,
} from "../kiteUtils"
import logger from "../logger"
import { CHASE_Q_NAME, redisConnection } from "../queue"
import { ms, postToSlack, toIst, withRemoteRetry } from "../utils"

const OPEN_MINUTES = 9 * 60 + 16 // 9:16 AM IST
const CLOSE_MINUTES = 15 * 60 + 49 // 3:49 PM IST
const ROLLOVER_MINUTES = 15 * 60 // 3:00 PM IST
const SYNTHETIC_ROLLOVER_MINUTES = 14 * 60 + 30 // 2:30 PM IST
const AFTERNOON_SL_MINUTES = 13 * 60 + 15 // 1:15 PM IST

async function processCalculateEMA(job: Job) {
  const { user, strategy = CHASE_STRATEGY.NIFTY_FUTURES } = job.data as any
  logger.info(`[processCalculateEMA] job ${job.id} strategy=${strategy}`)

  if (!user) {
    logger.error("[processCalculateEMA] missing user payload")
    return null
  }

  const accessToken = user?.session?.access_token
  if (!accessToken) {
    logger.error("[processCalculateEMA] no access token in job data")
    return null
  }

  const now = dayjs()
  const isSpot = strategy === CHASE_STRATEGY.NIFTY_SPOT
  if (!isSpot && strategy !== CHASE_STRATEGY.NIFTY_FUTURES) {
    logger.error(`[processCalculateEMA] unknown strategy ${strategy}`)
    return null
  }

  let instruments: any[]
  if (isSpot) {
    instruments = [NIFTY_SPOT_INSTRUMENT]
  } else {
    const futuresInstruments = await getFnOExpiries("NIFTY", "FUT")
    if (!futuresInstruments.length) {
      logger.warn("[processCalculateEMA] no FUT instruments found for NIFTY")
      return []
    }

    const currentExpiry = dayjs(futuresInstruments[0].expiry).startOf("day")
    const currentExpiryToday = currentExpiry.isSame(now.startOf("day"), "day")
    instruments =
      currentExpiryToday && futuresInstruments[1]
        ? futuresInstruments.slice(0, 2)
        : [futuresInstruments[0]]
  }

  const results = await Promise.all(
    instruments.map(async instrument => {
      try {
        const prevRow = await getLatestEma(instrument.tradingsymbol)
        // Use the stored EMA only when it was calculated last hour, or yesterday at 16:15 for the 10:15 run.
        const prevEMA = await getEmaCalculatedInPreviousSlot(
          prevRow,
          now,
          accessToken,
          instrument.tradingsymbol
        )
        logger.info(
          `[processCalculateEMA] calculating EMA for ${instrument.tradingsymbol} with latest EMA ${prevRow?.ema ?? "null"} and previous-slot EMA ${prevEMA ?? "null"}`
        )
        const emaResult = await calculateEma(instrument, prevEMA, accessToken)
        if (!emaResult) {
          logger.warn(
            `[processCalculateEMA] skipped for ${instrument.tradingsymbol} due to insufficient candle data or no current-day candles`
          )
          return null
        }

        const instrumentToken = Number(instrument.instrument_token)
        if (Number.isNaN(instrumentToken)) {
          throw new Error(`Invalid instrument_token for ${instrument.tradingsymbol}`)
        }

        await insertEma({
          createdAt: now.toDate(),
          tradingsymbol: instrument.tradingsymbol,
          instrumentToken,
          ema: emaResult.ema,
          highestHigh: emaResult.highestHigh,
          lowestLow: emaResult.lowestLow,
          lastClose: emaResult.lastClose,
        })
        logger.info(
          `[processCalculateEMA] inserted EMA for ${instrument.tradingsymbol} EMA=${emaResult.ema.toFixed(2)}`
        )

        return {
          tradingsymbol: instrument.tradingsymbol,
          instrumentToken: instrument.instrument_token,
          lotSize: (instrument as any).lot_size ?? 1,
          ...emaResult,
        }
      } catch (error) {
        logger.error(`[processCalculateEMA] failed for ${instrument.tradingsymbol}`, error)
        return null
      }
    })
  )

  const filteredResults = results.filter(Boolean)
  const todaysDate = toIst(now).format("YYYY-MM-DD HH:mm:ss")
  if (filteredResults.length) {
    await generateSignal(
      filteredResults as any[],
      todaysDate,
      accessToken,
      isSpot ? CHASE_STATUS_ID.NIFTY_SPOT : CHASE_STATUS_ID.NIFTY_FUTURES
    )
  }
  return filteredResults
}

/**
 * Runs every 30 seconds from 09:16 to 15:39 IST for an open chase position.
 * At the open, and again after 13:15, it moves the stop using the latest EMA.
 * On expiry day at 15:00 it rolls the futures contract. Between those checks it
 * watches minute candles for a stop breach or for a pending entry to trigger.
 * Broker orders are placed only when today's chase plan has lots.
 */
async function processUpdateSL(job: Job) {
  const { strategy = CHASE_STRATEGY.NIFTY_FUTURES } = job.data as { strategy?: string }
  const chaseStatusId =
    strategy === CHASE_STRATEGY.NIFTY_SPOT
      ? CHASE_STATUS_ID.NIFTY_SPOT
      : CHASE_STATUS_ID.NIFTY_FUTURES
  logger.info(`[processUpdateSL] job ${job.id} strategy=${strategy} chaseStatusId=${chaseStatusId}`)

  const now = dayjs()
  const nowIst = toIst(now)
  const currentMinutes = nowIst.hour() * 60 + nowIst.minute();
  // 09:16 through 15:29. The repeatable job runs a little wider than this window.
  if (currentMinutes < OPEN_MINUTES || currentMinutes > CLOSE_MINUTES) {
    logger.info("[processUpdateSL] markets closed, skipping")
    return null
  }

  let chaseStatusData: Awaited<ReturnType<typeof getChaseStatus>>
  try {
    chaseStatusData = await getChaseStatus(chaseStatusId)
    logger.info(
      `[processUpdateSL] ${chaseStatusData?.tradingsymbol ?? "none"} chase status: ${JSON.stringify(chaseStatusData)}`
    )
  } catch (err) {
    logger.error("[processUpdateSL] getChaseStatus threw:", err)
    return null
  }
  if (!chaseStatusData) {
    logger.error("[processUpdateSL] failed to get chase status")
    return null
  }

  const {
    status: currentStatus,
    tradingsymbol,
    stoploss,
    entryPoint,
    instrumentToken,
    createdAt,
  } = chaseStatusData
  const notifySlack = (message: string) => postToSlack(message, tradingsymbol ?? undefined)

  // Nothing to trail until a signal has armed an entry or a position is open.
  if (
    !currentStatus ||
    !tradingsymbol ||
    !instrumentToken ||
    currentStatus === CHASE_STATUS.AWAITING_SIGNAL
  ) {
    logger.info(`[processUpdateSL] ${tradingsymbol ?? "none"} no active chase position`)
    return "No active chase position"
  }

  const { user } = job.data as any
  const accessToken = user?.session?.access_token
  if (!accessToken) {
    logger.error(`[processUpdateSL] ${tradingsymbol} no access token in job data`)
    return null
  }

  const kite = getKiteInstance(accessToken)

  const isSpot = strategy === CHASE_STRATEGY.NIFTY_SPOT
  const planStrategy = isSpot
    ? STRATEGIES.SUBSCRIBE_CHASE_SYNTHETIC_FUTURES
    : STRATEGIES.SUBSCRIBE_CHASE
  const subscribeChaseJob = await getSubscribeChaseJob(planStrategy)
  const isAutomated = subscribeChaseJob !== null && (subscribeChaseJob.lots ?? 0) > 0
  const lots = subscribeChaseJob?.lots ?? 0
  const futuresInstruments = isSpot ? [] : await getFnOExpiries("NIFTY", "FUT")
  const activeInstrumentData = isSpot
    ? NIFTY_SPOT_INSTRUMENT
    : futuresInstruments.find((i: any) => i.tradingsymbol === tradingsymbol)
  const lotSize: number = (activeInstrumentData as any)?.lot_size ?? 1
  const quantity = lots * lotSize

  // First stop of the session. Runs at 9:16 or later, so a schedule started after the open
  // still sets it. updatedAt on today's date means that stop was already written.
  const slUpdatedAt = chaseStatusData.updatedAt ? toIst(chaseStatusData.updatedAt) : null
  const slSetToday = slUpdatedAt?.format("YYYY-MM-DD") === nowIst.format("YYYY-MM-DD")
  if (
    (currentStatus === CHASE_STATUS.LONG || currentStatus === CHASE_STATUS.SHORT) &&
    currentMinutes >= OPEN_MINUTES &&
    !slSetToday
  ) {
    const prevRow = await getLatestEma(tradingsymbol)

    const previousTradingDayDayjs = toIst(
      await withRemoteRetry(async () => getPreviousTradingDay(accessToken), ms(40))
    )
    const previousTradingDay = previousTradingDayDayjs.format("YYYY-MM-DD")
    const previousCloseEmaAt = previousTradingDayDayjs
      .startOf("day")
      .set("hour", 16)
      .set("minute", 15)
      .set("second", 0)
      .set("millisecond", 0)
    const prevRowCreatedAt = prevRow?.createdAt ? toIst(prevRow.createdAt).startOf("minute") : null
    const emaIsFromPreviousClose = prevRowCreatedAt?.isSame(previousCloseEmaAt) ?? false

    let result: { ema: number; lastClose: number; lowestLow: number; highestHigh: number } | null

    if (!emaIsFromPreviousClose) {
      logger.info(
        `[processUpdateSL] ${tradingsymbol} prevRow not from previous trading day at 4:15 PM IST, calculating EMA freshly`
      )
      result = await withRemoteRetry(
        async () => calculateEma(activeInstrumentData as any, null, accessToken),
        ms(40)
      )
    } else {
      const candles = (await withRemoteRetry(
        async () =>
          kite.getHistoricalData(
            instrumentToken,
            "60minute",
            nowIst.subtract(1, "hour").toDate(),
            nowIst.toDate()
          ),
        ms(40)
      )) as HistoricalData[]
      if (!Array.isArray(candles) || !candles.length) {
        logger.error(`[processUpdateSL] no candles for ${tradingsymbol}`)
        return null
      }
      result = calculate40EMA(candles, prevRow!.ema, tradingsymbol)
    }

    if (!result) {
      logger.error(`[processUpdateSL] ${tradingsymbol} EMA calculation returned null`)
      return null
    }

    const { ema, lastClose, lowestLow, highestHigh } = result
    const longT1 = Math.round(1.004 * ema)
    const shortT1 = Math.round(0.996 * ema)
    logger.info(
      `[processUpdateSL] ${tradingsymbol} ema=${ema} lastClose=${lastClose} longT1=${longT1} shortT1=${shortT1}`
    )

    const createdAtDate = createdAt ? toIst(createdAt).format("YYYY-MM-DD") : ""
    logger.info(
      `[processUpdateSL] ${tradingsymbol} previousTradingDay=${previousTradingDay} createdAtDate=${createdAtDate}`
    )
    let newStoploss = stoploss ?? 0
    const netQty = isAutomated && quantity > 0 ? await getNetPositionQty(kite, tradingsymbol) : 0
    const hasPosition = currentStatus === CHASE_STATUS.LONG ? netQty > 0 : netQty < 0

    // Position was opened on the previous session. Tighten or exit from the opening price.
    if (currentStatus === CHASE_STATUS.LONG && previousTradingDay === createdAtDate) {
      if (lastClose >= longT1) {
        newStoploss = Math.max(newStoploss, ema)
        logger.info(
          `[processUpdateSL] ${tradingsymbol} Update SL to ${newStoploss} as lastClose>=longSignalT1Tolerance`
        )
        await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
        await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          tradingsymbol,
          instrumentToken,
        })
        if (isAutomated && quantity > 0) {
          if (hasPosition) await placeSL(tradingsymbol, TRANSACTION_TYPE.SELL, quantity, accessToken, newStoploss)
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      } else if (ema <= lastClose && lastClose <= longT1) {
        const prevDayEma = await getEmaByDate(tradingsymbol, previousTradingDayDayjs.toDate())
        const previousDayLow = prevDayEma?.lowestLow ?? lowestLow
        logger.info(
          `[processUpdateSL] ${tradingsymbol} previousDayLow: ${previousDayLow}, ema: ${ema}, as chase is long and lastClose is less than longT1`
        )
        newStoploss = Math.max(newStoploss, Math.round((previousDayLow + ema) / 2))
        await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
        await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          tradingsymbol,
          instrumentToken,
        })
        if (isAutomated && quantity > 0) {
          if (hasPosition) await placeSL(tradingsymbol, TRANSACTION_TYPE.SELL, quantity, accessToken, newStoploss)
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      } else if (lastClose <= shortT1) {
        await notifySlack(
          `:rotating_light: Action $chase: Transaction Alert Exit ${tradingsymbol} AT CMP :stop_sign:`
        )
        const { success, error } = await updateChaseStatus({
          id: chaseStatusId,
          stoploss: lastClose,
          updatedAt: new Date(),
          createdAt: new Date(),
          status: CHASE_STATUS.AWAITING_SIGNAL,
          tradingsymbol,
          instrumentToken,
          isSignalBreachingTolerance: false,
        })
        if (success) {
          await insertChaseLog({ tradingsymbol, transactionType: TRANSACTION_TYPE.SELL, averagePrice: lastClose })
          if (isSpot) {
            await exitSyntheticFuturesOrder(accessToken)
          } else if (isAutomated && quantity > 0) {
            if (hasPosition)
              await placeKiteOrder(accessToken, {
                tradingsymbol,
                exchange: "NFO",
                transaction_type: TRANSACTION_TYPE.SELL,
                quantity,
                order_type: "MARKET",
                product: "NRML",
                tag: "chase",
              } as any)
            else
              logger.info(
                `[processUpdateSL] no open position for ${tradingsymbol} — skipping exit order`
              )
          }
        } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      } else if (shortT1 <= lastClose && lastClose <= ema) {
        newStoploss = Math.max(newStoploss, lowestLow)
        await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
        await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          tradingsymbol,
          instrumentToken,
        })
        if (isAutomated && quantity > 0) {
          if (hasPosition) await placeSL(tradingsymbol, TRANSACTION_TYPE.SELL, quantity, accessToken, newStoploss)
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      }
    // Same opening adjustment for a short carried from the previous session.
    } else if (currentStatus === CHASE_STATUS.SHORT && previousTradingDay === createdAtDate) {
      if (lastClose <= shortT1) {
        newStoploss = Math.min(newStoploss, ema)
        await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
        await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          tradingsymbol,
          instrumentToken,
        })
        if (isAutomated && quantity > 0) {
          if (hasPosition) await placeSL(tradingsymbol, TRANSACTION_TYPE.BUY, quantity, accessToken, newStoploss)
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      } else if (ema >= lastClose && lastClose >= shortT1) {
        const prevDayEma = await getEmaByDate(tradingsymbol, previousTradingDayDayjs.toDate())
        const previousDayHigh = prevDayEma?.highestHigh ?? highestHigh
        logger.info(
          `[processUpdateSL] ${tradingsymbol} previousDayHigh: ${previousDayHigh}, ema: ${ema}`
        )
        newStoploss = Math.min(newStoploss, Math.round((previousDayHigh + ema) / 2)) // Previous day high
        await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
        await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          tradingsymbol,
          instrumentToken,
        })
        if (isAutomated && quantity > 0) {
          if (hasPosition) await placeSL(tradingsymbol, TRANSACTION_TYPE.BUY, quantity, accessToken, newStoploss)
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      } else if (longT1 >= lastClose && lastClose >= ema) {
        newStoploss = Math.min(newStoploss, highestHigh)
        await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
        await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          tradingsymbol,
          instrumentToken,
        })
        if (isAutomated && quantity > 0) {
          if (hasPosition) await placeSL(tradingsymbol, TRANSACTION_TYPE.BUY, quantity, accessToken, newStoploss)
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      } else if (lastClose >= longT1) {
        await notifySlack(
          `:rotating_light: Action $chase: Transaction Alert Exit ${tradingsymbol} AT CMP :stop_sign:`
        )
        const { success, error } = await updateChaseStatus({
          id: chaseStatusId,
          stoploss: newStoploss,
          updatedAt: new Date(),
          createdAt: new Date(),
          status: CHASE_STATUS.AWAITING_SIGNAL,
          tradingsymbol,
          instrumentToken,
          isSignalBreachingTolerance: false,
        })
        if (success) {
          await insertChaseLog({ tradingsymbol, transactionType: TRANSACTION_TYPE.BUY, averagePrice: lastClose })
          if (isSpot) {
            await exitSyntheticFuturesOrder(accessToken)
          } else if (isAutomated && quantity > 0) {
            if (hasPosition)
              await placeKiteOrder(accessToken, {
                tradingsymbol,
                exchange: "NFO",
                transaction_type: TRANSACTION_TYPE.BUY,
                quantity,
                order_type: "MARKET",
                product: "NRML",
                tag: "chase",
              } as any)
            else
              logger.info(
                `[processUpdateSL] no open position for ${tradingsymbol} — skipping exit order`
              )
          }
        } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      }
    } else {
      // Different day — update SL to EMA
      newStoploss =
        currentStatus === CHASE_STATUS.LONG
          ? Math.max(newStoploss, ema)
          : Math.min(newStoploss, ema)
      await notifySlack(`:zap: Action $chase: Update SL for ${tradingsymbol} to ${newStoploss}`)
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        stoploss: newStoploss,
        updatedAt: new Date(),
        tradingsymbol,
        instrumentToken,
        isSignalBreachingTolerance: false,
      })
      if (success) {
        if (isAutomated && quantity > 0) {
          if (hasPosition)
            await placeSL(
              tradingsymbol,
              currentStatus === CHASE_STATUS.LONG ? TRANSACTION_TYPE.SELL : TRANSACTION_TYPE.BUY,
              quantity,
              accessToken,
              newStoploss
            )
          else
            logger.info(
              `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
            )
        }
      } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
    }

    return { stoploss: newStoploss }
  }

  // After 13:15, trail the stop to the latest EMA once for a position opened on an earlier day.
  if (
    (currentStatus === CHASE_STATUS.LONG || currentStatus === CHASE_STATUS.SHORT) &&
    currentMinutes > AFTERNOON_SL_MINUTES
  ) {
    const createdAtDate = createdAt ? toIst(createdAt).format("YYYY-MM-DD") : ""
    const updatedAtIst = toIst(chaseStatusData.updatedAt ?? now)
    const updatedAtMinutes = updatedAtIst.hour() * 60 + updatedAtIst.minute()
    const updatedToday = updatedAtIst.format("YYYY-MM-DD") === nowIst.format("YYYY-MM-DD")
    const alreadyAdjusted = updatedToday && updatedAtMinutes > AFTERNOON_SL_MINUTES

    if (createdAtDate !== nowIst.format("YYYY-MM-DD") && !alreadyAdjusted) {
      const prevRow = await getLatestEma(tradingsymbol)
      if (!prevRow) {
        logger.error(`[processUpdateSL] ${tradingsymbol} no EMA row for the 13:15 stop update`)
        return null
      }
      const candles = (await withRemoteRetry(
        async () =>
          kite.getHistoricalData(
            instrumentToken,
            "60minute",
            nowIst.subtract(1, "hour").toDate(),
            nowIst.toDate()
          ),
        ms(40)
      )) as HistoricalData[]
      if (!Array.isArray(candles) || !candles.length) {
        logger.error(`[processUpdateSL] ${tradingsymbol} no candles for the 13:15 EMA update`)
        return null
      }
      const emaResult = calculate40EMA(candles, prevRow.ema, tradingsymbol)
      if (!emaResult) {
        logger.error(`[processUpdateSL] ${tradingsymbol} 13:15 EMA calculation returned null`)
        return null
      }
      const newStoploss =
        currentStatus === CHASE_STATUS.LONG
          ? Math.max(emaResult.ema, stoploss ?? 0)
          : Math.min(emaResult.ema, stoploss ?? 0)
      logger.info(
        `[processUpdateSL] ${tradingsymbol} after 13:15, updating SL to ${newStoploss}`
      )
      await notifySlack(
        `:shield: Action $chase: Chase is currently ${currentStatus}, update the stoploss to ${newStoploss} for symbol:${tradingsymbol}`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        stoploss: newStoploss,
        updatedAt: new Date(),
        tradingsymbol,
        instrumentToken,
      })
      if (!success) {
        logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      } else if (isAutomated && quantity > 0) {
        const netQty = await getNetPositionQty(kite, tradingsymbol)
        const hasPosition = currentStatus === CHASE_STATUS.LONG ? netQty > 0 : netQty < 0
        if (hasPosition) {
          await placeSL(
            tradingsymbol,
            currentStatus === CHASE_STATUS.LONG ? TRANSACTION_TYPE.SELL : TRANSACTION_TYPE.BUY,
            quantity,
            accessToken,
            newStoploss
          )
        } else {
          logger.info(
            `[processUpdateSL] no open position for ${tradingsymbol} — skipping SL order`
          )
        }
      }
      return { stoploss: newStoploss }
    }
  }

  const currentExpiry = isSpot ? null : dayjs(activeInstrumentData?.expiry)?.startOf("day")
  const currentExpiryToday = currentExpiry?.isSame(now.startOf("day"), "day") ?? false

  // Synthetic rollover: on weekly expiry, exit the expiring pair and open next week.
  if (isSpot && currentMinutes === SYNTHETIC_ROLLOVER_MINUTES) {
    await rollOverSyntheticFutures(accessToken)
  }

  // Rollover: switch to next month's contract
  if (
    (currentStatus === CHASE_STATUS.LONG || currentStatus === CHASE_STATUS.SHORT) &&
    currentMinutes === ROLLOVER_MINUTES &&
    currentExpiryToday
  ) {
    const nextInstrument = futuresInstruments[1]
    const prevRow = await getLatestEma(nextInstrument.tradingsymbol)
    const emaResult = await calculateEma(nextInstrument, prevRow?.ema ?? null, accessToken)
    if (!emaResult) {
      logger.error(`[processUpdateSL] rollover EMA calc failed for ${nextInstrument.tradingsymbol}`)
      return null
    }
    const newStoploss = emaResult.ema
    logger.info(
      `[processUpdateSL] Rollover to ${nextInstrument.tradingsymbol} with new SL ${newStoploss}`
    )
    await notifySlack(
      `:repeat: Action $chase: Transaction Alert, Rollover to :arrow_right: ${nextInstrument.tradingsymbol}, Chase is now *${currentStatus}* with stoploss: *${newStoploss}* :shield:`
    )
    const { success, error } = await updateChaseStatus({
      id: chaseStatusId,
      stoploss: newStoploss,
      updatedAt: new Date(),
      createdAt: new Date(),
      tradingsymbol: nextInstrument.tradingsymbol,
      instrumentToken: Number(nextInstrument.instrument_token),
      isSignalBreachingTolerance: false,
      entryPoint: emaResult.lastClose,
    })
    if (!success) {
      logger.error(
        `[processUpdateSL] ${tradingsymbol} error updating chase_status on rollover to ${nextInstrument.tradingsymbol}:`,
        error
      )
      return null
    }
    const ltpData = await kite.getLTP(`NFO:${tradingsymbol}`)
    const ltp = (ltpData as any)[`NFO:${tradingsymbol}`]?.last_price ?? 0
    await insertChaseLog({
      tradingsymbol,
      transactionType: currentStatus === CHASE_STATUS.SHORT ? TRANSACTION_TYPE.BUY : TRANSACTION_TYPE.SELL,
      averagePrice: ltp,
    })
    await insertChaseLog({
      tradingsymbol: nextInstrument.tradingsymbol,
      transactionType: currentStatus === CHASE_STATUS.SHORT ? TRANSACTION_TYPE.SELL : TRANSACTION_TYPE.BUY,
      averagePrice: emaResult.lastClose,
    })
    if (isAutomated && quantity > 0) {
      const rolloverNetQty = await getNetPositionQty(kite, tradingsymbol)
      if (rolloverNetQty === 0) {
        logger.info(
          `[processUpdateSL] no open position for ${tradingsymbol} — skipping rollover orders`
        )
      } else {
        const newLotSize: number = (nextInstrument as any)?.lot_size ?? lotSize
        const newQuantity = lots * newLotSize
        const exitSide = currentStatus === CHASE_STATUS.LONG ? TRANSACTION_TYPE.SELL : TRANSACTION_TYPE.BUY
        const entrySide = currentStatus === CHASE_STATUS.LONG ? TRANSACTION_TYPE.BUY : TRANSACTION_TYPE.SELL
        const allOrders = (await kite.getOrders()) as Order[]
        const existingSLOrder = allOrders.find(
          o =>
            o.tradingsymbol === tradingsymbol &&
            o.transaction_type === exitSide &&
            o.status === ORDER_STATUS.TRIGGER_PENDING
        )
        if (existingSLOrder) {
          await kite.modifyOrder("regular", existingSLOrder.order_id, {
            order_type: "MARKET",
            market_protection: 2,
          } as any)
          logger.info(
            `[processUpdateSL] Converted SL order ${existingSLOrder.order_id} to MARKET for ${tradingsymbol} rollover`
          )
        } else {
          await placeKiteOrder(accessToken, {
            tradingsymbol,
            exchange: "NFO",
            transaction_type: exitSide,
            quantity,
            order_type: "MARKET",
            product: "NRML",
            tag: "chase",
          } as any)
        }
        await placeKiteOrder(accessToken, {
          tradingsymbol: nextInstrument.tradingsymbol,
          exchange: "NFO",
          transaction_type: entrySide,
          quantity: newQuantity,
          order_type: "MARKET",
          product: "NRML",
          tag: "chase",
        } as any)
        await placeSL(nextInstrument.tradingsymbol, exitSide, newQuantity, accessToken, newStoploss)
      }
    }
    return { signal: "ROLLOVER", stoploss: newStoploss }
  }

  // Every minute: check 2-min candles for SL breach or entry trigger
  if (
    currentStatus === CHASE_STATUS.SHORT ||
    currentStatus === CHASE_STATUS.LONG ||
    currentStatus === CHASE_STATUS.AWAITING_SHORT ||
    currentStatus === CHASE_STATUS.AWAITING_LONG
  ) {
    const candles = (await kite.getHistoricalData(
      instrumentToken,
      "minute",
      nowIst.subtract(2, "minute").toDate(),
      nowIst.toDate()
    )) as HistoricalData[]
    if (!Array.isArray(candles) || !candles.length) {
      logger.warn(`[processUpdateSL] no 2-min candles for ${tradingsymbol}`)
      return null
    }

    const candle = candles[candles.length - 1]
    logger.info(
      `[processUpdateSL] ${tradingsymbol} last candle date=${candle.date} open=${candle.open} high=${candle.high} low=${candle.low} close=${candle.close}`
    )

    // Stop touched: leave the position and wait for the next hourly signal.
    if (currentStatus === CHASE_STATUS.SHORT && candle.high >= (stoploss ?? 0)) {
      logger.info(`[processUpdateSL] SL breached SHORT for ${tradingsymbol}`)
      await notifySlack(
        `:rotating_light: Transaction alert exit_short. Chase is now Awaiting Signal :hourglass_flowing_sand:`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        status: CHASE_STATUS.AWAITING_SIGNAL,
        isSignalBreachingTolerance: false,
      })
      if (success) {
        await insertChaseLog({ tradingsymbol, transactionType: TRANSACTION_TYPE.BUY, averagePrice: stoploss ?? 0 })
        if (isSpot) await exitSyntheticFuturesOrder(accessToken)
      } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      return { signal: "TRANSACTION_ALERT", stoploss }
    } else if (currentStatus === CHASE_STATUS.LONG && candle.low <= (stoploss ?? 0)) {
      logger.info(`[processUpdateSL] SL breached LONG for ${tradingsymbol}`)
      await notifySlack(
        `:rotating_light: Transaction alert exit_long. Chase is now Awaiting Signal :hourglass_flowing_sand:`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        status: CHASE_STATUS.AWAITING_SIGNAL,
        isSignalBreachingTolerance: false,
      })
      if (success) {
        await insertChaseLog({
          tradingsymbol,
          transactionType: TRANSACTION_TYPE.SELL,
          averagePrice: stoploss ?? 0,
        })
        if (isSpot) await exitSyntheticFuturesOrder(accessToken)
      } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      return { signal: "TRANSACTION_ALERT", stoploss }
    // Pending long entry filled. Record the fill and place the protective stop.
    } else if (currentStatus === CHASE_STATUS.AWAITING_LONG && candle.high >= (entryPoint ?? 0)) {
      logger.info(`[processUpdateSL] Entry triggered AWAITING_LONG for ${tradingsymbol}`)
      await notifySlack(`:rocket: Transaction Alert enter_long. Chase is now *Long* :arrow_up:`)
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        status: CHASE_STATUS.LONG,
        createdAt: new Date(),
        isSignalBreachingTolerance: false,
      })
      if (success) {
        await insertChaseLog({
          tradingsymbol,
          transactionType: TRANSACTION_TYPE.BUY,
          averagePrice: entryPoint ?? 0,
        })
        if (isSpot) {
          await placeSyntheticFuturesOrder(accessToken, CHASE_STATUS.LONG)
        } else if (isAutomated && quantity > 0) {
          // Entry was placed as SL-M in generateSignal; only place the stop-loss order here
          const entryNetQty = await getNetPositionQty(kite, tradingsymbol)
          if (entryNetQty > 0) {
            await placeKiteOrder(accessToken, {
              tradingsymbol,
              exchange: "NFO",
              transaction_type: TRANSACTION_TYPE.SELL,
              quantity,
              order_type: "SL",
              product: "NRML",
              tag: "chase",
              trigger_price: stoploss ?? 0,
              price: (stoploss ?? 0) - 5,
            } as any)
          } else {
            logger.info(
              `[processUpdateSL] no long position for ${tradingsymbol} — entry SL-M may not have filled yet, skipping SL order`
            )
          }
        }
      } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      return { signal: "TRANSACTION_ALERT", stoploss }
    // Pending short entry filled. Record the fill and place the protective stop.
    } else if (currentStatus === CHASE_STATUS.AWAITING_SHORT && candle.low <= (entryPoint ?? 0)) {
      logger.info(`[processUpdateSL] Entry triggered AWAITING_SHORT for ${tradingsymbol}`)
      await notifySlack(`:rocket: Transaction Alert enter_short. Chase is now *Short* :arrow_down:`)
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        status: CHASE_STATUS.SHORT,
        createdAt: new Date(),
        isSignalBreachingTolerance: false,
      })
      if (success) {
        await insertChaseLog({
          tradingsymbol,
          transactionType: TRANSACTION_TYPE.SELL,
          averagePrice: entryPoint ?? 0,
        })
        if (isSpot) {
          await placeSyntheticFuturesOrder(accessToken, CHASE_STATUS.SHORT)
        } else if (isAutomated && quantity > 0) {
          // Entry was placed as SL-M in generateSignal; only place the stop-loss order here
          const entryNetQty = await getNetPositionQty(kite, tradingsymbol)
          if (entryNetQty < 0) {
            await placeKiteOrder(accessToken, {
              tradingsymbol,
              exchange: "NFO",
              transaction_type: TRANSACTION_TYPE.BUY,
              quantity,
              order_type: "SL",
              product: "NRML",
              tag: "chase",
              trigger_price: stoploss ?? 0,
              price: (stoploss ?? 0) + 5,
            } as any)
          } else {
            logger.info(
              `[processUpdateSL] no short position for ${tradingsymbol} — entry SL-M may not have filled yet, skipping SL order`
            )
          }
        }
      } else logger.error(`[processUpdateSL] ${tradingsymbol} error updating chase_status:`, error)
      return { signal: "TRANSACTION_ALERT", stoploss }
    }
  }

  logger.info(`[processUpdateSL] ${tradingsymbol} no action taken`)
  return null
}

const worker = new Worker(
  CHASE_Q_NAME,
  async job => {
    const name = job.name || ""
    switch (name) {
      case "calculateEMA":
        return processCalculateEMA(job)
      case "updateSL":
        return processUpdateSL(job)
      default: {
        logger.info(`[chaseQueue] unknown job name ${name}`)
        return null
      }
    }
  },
  {
    connection: redisConnection,
    concurrency: 1,
    lockDuration: ms(5 * 60),
  }
)

worker.on("error", err => {
  logger.error("🔴 [chaseQueue] worker error", err)
})

worker.on("failed", (job, err) => {
  logger.error(`🔴 [chaseQueue] job ${job?.id} (${job?.name}) failed`, err)
})

export default worker
