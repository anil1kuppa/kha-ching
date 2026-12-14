import dayjs from "dayjs"
import logger from "./logger"
import { toIst, postToSlack } from "./utils"
import { getPreviousTradingDay, placeKiteOrder, getKiteInstance, cancelOrder } from "./kiteUtils"
import {
  getChaseStatus,
  updateChaseStatus,
  getSubscribeChaseJob,
} from "./drizzleDbUtils"
import { CHASE_STATUS, CHASE_STATUS_ID, STRATEGIES, TRANSACTION_TYPE } from "./constants"

export type ChaseInstrument = {
  tradingsymbol: string
  instrumentToken: number
  ema: number
  highestHigh: number
  lowestLow: number
  lastClose: number
  lotSize: number
}

/**
 * Returns the stored EMA only when that row is the one calculated in the previous slot.
 * At 10:15 the previous slot is the prior trading day at 16:15. After 10:15 it is one hour ago.
 * Any other timestamp means the latest row is stale, so the caller recalculates from candles.
 */
export const getEmaCalculatedInPreviousSlot = async (
  prevRow: any,
  now: dayjs.Dayjs,
  accessToken: string,
  tradingsymbol: string
): Promise<number | null> => {
  if (!prevRow) {
    return null
  }

  const nowIst = toIst(now)
  const currentMinute = nowIst.startOf("minute")
  // First hourly run of the session. Earlier rows belong to a previous day.
  const firstRun = nowIst
    .set("hour", 10)
    .set("minute", 15)
    .set("second", 0)
    .set("millisecond", 0)
  const prevCreatedAt = prevRow.createdAt ? toIst(prevRow.createdAt).startOf("minute") : null
  logger.info(
    `[chaseQueue] ${tradingsymbol} getEmaCalculatedInPreviousSlot currentMinute=${currentMinute.format("HH:mm")} firstRun=${firstRun.format("HH:mm")} prevCreatedAt=${prevCreatedAt ? prevCreatedAt.format("HH:mm") : "null"}`
  )

  if (!prevCreatedAt) {
    return null
  }

  if (currentMinute.isSame(firstRun)) {
    // 10:15 continues from the previous trading day's 16:15 EMA.
    const previousTradingDay = toIst(await getPreviousTradingDay(accessToken)).startOf("day")
    const previousTradingDayTarget = previousTradingDay.set("hour", 16).set("minute", 15)
    return prevCreatedAt.isSame(previousTradingDayTarget) ? prevRow.ema : null
  }

  if (currentMinute.isAfter(firstRun)) {
    // Later hourly runs continue from the EMA stored one hour ago.
    const target = currentMinute.subtract(1, "hour")
    return prevCreatedAt.isSame(target) ? prevRow.ema : null
  }

  return null
}

async function placeEntryTriggerOrder(
  instrument: ChaseInstrument,
  side: TRANSACTION_TYPE,
  triggerPrice: number,
  accessToken: string
): Promise<void> {
  const subscribeChaseJob = await getSubscribeChaseJob(STRATEGIES.SUBSCRIBE_CHASE)
  const lots = subscribeChaseJob?.lots ?? 0
  if (lots <= 0) {
    logger.info(
      `[generateSignal] ${instrument.tradingsymbol} not subscribed to chase — skipping entry trigger order`
    )
    return
  }
  const quantity = lots * (instrument.lotSize ?? 1)

  const kite = getKiteInstance(accessToken)
  const ltpData = await kite.getLTP(`NFO:${instrument.tradingsymbol}`)
  const ltp: number = (ltpData as any)[`NFO:${instrument.tradingsymbol}`]?.last_price ?? 0
  const alreadyBreached = side === TRANSACTION_TYPE.BUY ? ltp >= triggerPrice : ltp <= triggerPrice

  if (alreadyBreached) {
    logger.info(
      `[generateSignal] price already breached (ltp=${ltp} trigger=${triggerPrice}) — placing MARKET ${side} for ${instrument.tradingsymbol} qty=${quantity}`
    )
    await placeKiteOrder(accessToken, {
      tradingsymbol: instrument.tradingsymbol,
      exchange: "NFO",
      transaction_type: side,
      quantity,
      order_type: "MARKET",
      product: "NRML",
      tag: "chase",
    } as any)
  } else {
    logger.info(
      `[generateSignal] placing SL-M ${side} entry trigger order for ${instrument.tradingsymbol} at ${triggerPrice} qty=${quantity}`
    )
    await placeKiteOrder(accessToken, {
      tradingsymbol: instrument.tradingsymbol,
      exchange: "NFO",
      transaction_type: side,
      quantity,
      order_type: "SL",
      product: "NRML",
      trigger_price: triggerPrice,
      price: side === TRANSACTION_TYPE.BUY ? triggerPrice + 5 : triggerPrice - 5,
      tag: "chase",
    } as any)
  }
}

/**
 * Turns the hourly EMA into a chase signal for the futures row (id 1) or the spot row (id 2).
 * On an expiry day `instruments` holds the current and next contract; the next contract is used.
 * An open long or short is left to updateSL. A new signal is only raised while awaiting one.
 * Broker orders are placed for futures only. Spot updates the chase row and posts to Slack.
 */
export const generateSignal = async (
  instruments: ChaseInstrument[],
  todaysDate: string,
  accessToken: string,
  chaseStatusId: number
): Promise<void> => {
  const chaseStatusData = await getChaseStatus(chaseStatusId)
  const placesOrders = chaseStatusId === CHASE_STATUS_ID.NIFTY_FUTURES
  if (!chaseStatusData) {
    logger.error(`[generateSignal] no chase status data found for id=${chaseStatusId}`)
    return
  }
  logger.info(
    `[generateSignal] ${chaseStatusData.tradingsymbol ?? "none"} status=${JSON.stringify(chaseStatusData)} date=${todaysDate}`
  )

  let { status: currentStatus, tradingsymbol, stoploss, isSignalBreachingTolerance } =
    chaseStatusData

  if (!instruments.length) {
    logger.error(`[generateSignal] id=${chaseStatusId} no instruments found`)
    return
  }

  // Expiry day includes the next contract at index 1. Use that for the new signal.
  let instrument = instruments.length === 1 ? instruments[0] : instruments[1]
  const notifySlack = (message: string) => postToSlack(message, instrument.tradingsymbol)

  const hour = dayjs(todaysDate).hour()

  if (currentStatus === CHASE_STATUS.LONG || currentStatus === CHASE_STATUS.SHORT) {
    // Stop updates for an open position run in updateSL, including the check after 13:15.
    logger.info(`[generateSignal] ${tradingsymbol} chase already long/short, skipping`)
  } else if (currentStatus === CHASE_STATUS.AWAITING_SIGNAL && hour === 16) {
    // 16:15 stores the closing EMA. No fresh entry is raised after the session.
    logger.info(
      `[generateSignal] ${instrument.tradingsymbol} 4:15 PM EOD run — EMA stored, skipping signal generation`
    )
  } else if (currentStatus === CHASE_STATUS.AWAITING_SIGNAL) {
    const longTolerance = instrument.ema ? 1.002 * instrument.ema : 0
    const shortTolerance = instrument.ema ? 0.998 * instrument.ema : 0
    logger.info(
      `[generateSignal] ${instrument.tradingsymbol} awaiting signal; longTolerance=${longTolerance} shortTolerance=${shortTolerance}`
    )

    // Close more than 0.2% above the EMA: arm a long entry at the day's high.
    if (instrument.lastClose > longTolerance) {
      stoploss = Math.round(Math.min(instrument.ema, instrument.lowestLow))
      await notifySlack(
        `:rocket: Action $chase: Chase is AWAITING_LONG. 🚀 Enter on crossing ${instrument.highestHigh} for symbol: ${instrument.tradingsymbol}, stoploss ${stoploss} :shield:`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        stoploss,
        updatedAt: new Date(),
        createdAt: new Date(),
        entryPoint: instrument.highestHigh,
        status: CHASE_STATUS.AWAITING_LONG,
        tradingsymbol: instrument.tradingsymbol,
        instrumentToken: instrument.instrumentToken,
        isSignalBreachingTolerance: false,
      })
      if (!success) {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      } else if (placesOrders) {
        await placeEntryTriggerOrder(instrument, TRANSACTION_TYPE.BUY, instrument.highestHigh, accessToken)
      } else {
        logger.info(
          `[generateSignal] ${instrument.tradingsymbol} spot signal armed — no broker order`
        )
      }
    // Close more than 0.2% below the EMA: arm a short entry at the day's low.
    } else if (instrument.lastClose < shortTolerance) {
      stoploss = Math.round(Math.max(instrument.ema, instrument.highestHigh))
      await notifySlack(
        `:rotating_light: Action $chase: Chase is AWAITING_SHORT. 🔻 Enter on crossing ${instrument.lowestLow} for symbol: ${instrument.tradingsymbol}, stoploss ${stoploss} :shield:`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        stoploss,
        updatedAt: new Date(),
        createdAt: new Date(),
        entryPoint: instrument.lowestLow,
        status: CHASE_STATUS.AWAITING_SHORT,
        tradingsymbol: instrument.tradingsymbol,
        instrumentToken: instrument.instrumentToken,
        isSignalBreachingTolerance: false,
      })
      if (!success) {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      } else if (placesOrders) {
        await placeEntryTriggerOrder(instrument, TRANSACTION_TYPE.SELL, instrument.lowestLow, accessToken)
      } else {
        logger.info(
          `[generateSignal] ${instrument.tradingsymbol} spot signal armed — no broker order`
        )
      }
    } else {
      await notifySlack(
        `:grey_question: ${instrument.tradingsymbol} Entry Signal Not Found. :hourglass_flowing_sand: Chase is AwaitingSignal`
      )
    }
  } else if (
    currentStatus === CHASE_STATUS.AWAITING_LONG ||
    currentStatus === CHASE_STATUS.AWAITING_SHORT
  ) {
    // Keep validating the contract the pending signal was armed on.
    instrument = instruments.find(i => i.tradingsymbol === tradingsymbol) ?? instrument
    logger.info(`[generateSignal] validating signal for ${instrument.tradingsymbol}`)
    const longTolerance = instrument.ema ? 1.002 * instrument.ema : 0
    const shortTolerance = instrument.ema ? 0.998 * instrument.ema : 0

    if (hour === 16) {
      // A pending entry that did not trigger by 16:15 is dropped.
      logger.info(`[generateSignal] ${instrument.tradingsymbol} EOD — resetting to AWAITING_SIGNAL`)
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        updatedAt: new Date(),
        createdAt: new Date(),
        status: CHASE_STATUS.AWAITING_SIGNAL,
        isSignalBreachingTolerance: false,
      })
      if (!success) {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      }
    // Long setup is invalid once price closes through the stop, or the opposite tolerance was hit earlier.
    } else if (
      currentStatus === CHASE_STATUS.AWAITING_LONG &&
      (instrument.lastClose < (stoploss ?? 0) || isSignalBreachingTolerance)
    ) {
      await notifySlack(
        `:x: Action $chase: ${instrument.tradingsymbol} Signal Invalid. :no_entry_sign: Chase is now AwaitingSignal :hourglass_flowing_sand:`
      )
      if (placesOrders) await cancelOrder(instrument.tradingsymbol, TRANSACTION_TYPE.BUY, accessToken)
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        updatedAt: new Date(),
        createdAt: new Date(),
        status: CHASE_STATUS.AWAITING_SIGNAL,
        isSignalBreachingTolerance: false,
      })
      if (success) {
        await generateSignal(instruments, todaysDate, accessToken, chaseStatusId)
      } else {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      }
    // Price has crossed to the short side. Mark it so the next hour can cancel the long.
    } else if (
      currentStatus === CHASE_STATUS.AWAITING_LONG &&
      instrument.lastClose < shortTolerance
    ) {
      logger.info(
        `[generateSignal] ${instrument.tradingsymbol} awaiting long but below short tolerance — marking breach`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        updatedAt: new Date(),
        isSignalBreachingTolerance: true,
      })
      if (!success) {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      }
    // Short setup is invalid once price closes through the stop, or the opposite tolerance was hit earlier.
    } else if (
      currentStatus === CHASE_STATUS.AWAITING_SHORT &&
      (instrument.lastClose > (stoploss ?? 0) || isSignalBreachingTolerance)
    ) {
      await notifySlack(
        `:x: Action $chase: ${instrument.tradingsymbol} Signal Invalid. :no_entry_sign: Chase is now AwaitingSignal :hourglass_flowing_sand:`
      )
      if (placesOrders) await cancelOrder(instrument.tradingsymbol, TRANSACTION_TYPE.SELL, accessToken)
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        updatedAt: new Date(),
        createdAt: new Date(),
        status: CHASE_STATUS.AWAITING_SIGNAL,
        isSignalBreachingTolerance: false,
      })
      if (success) {
        await generateSignal(instruments, todaysDate, accessToken, chaseStatusId)
      } else {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      }
    // Price has crossed to the long side. Mark it so the next hour can cancel the short.
    } else if (
      currentStatus === CHASE_STATUS.AWAITING_SHORT &&
      instrument.lastClose > longTolerance
    ) {
      logger.info(
        `[generateSignal] ${instrument.tradingsymbol} awaiting short but above long tolerance — marking breach`
      )
      const { success, error } = await updateChaseStatus({
        id: chaseStatusId,
        isSignalBreachingTolerance: true,
        updatedAt: new Date(),
      })
      if (!success) {
        logger.error(
          `[generateSignal] ${instrument.tradingsymbol} error updating chase_status:`,
          error
        )
      }
    }
  }
}
