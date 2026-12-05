const path = require('path');
const { launchVenueContext } = require('./browser');
const { createLogger, timestamp, getTargetBookingDate, formatTargetDateLabel } = require('./utils');
const { LOG_DIR } = require('./config');
const {
  ensureLoggedIn,
  closeKnownPopups,
  enterBookingFromHome,
  switchCityToShanghai,
  clickHotel,
  openTimePicker,
  pickDateAndTime,
  clickBookingFlow,
  waitUntilNineAM,
  keepAlive,
  saveScreenshot,
  dumpStorageState,
  dumpDebugArtifacts,
  injectHelper,
  saveTaskState,
  getTaskState,
  resetTaskStateForNewRun,
} = require('./venue-flow');

function parseArgs() {
  const args = process.argv.slice(2);
  const getValue = (name) => {
    const exact = args.find(arg => arg.startsWith(`${name}=`));
    if (exact) return exact.slice(name.length + 1);
    const idx = args.indexOf(name);
    if (idx >= 0 && args[idx + 1]) return args[idx + 1];
    return null;
  };

  const targetDateRaw = getValue('--target-date');
  const explicitTargetDate = targetDateRaw ? new Date(`${targetDateRaw}T00:00:00+08:00`) : null;
  if (targetDateRaw && Number.isNaN(explicitTargetDate?.getTime?.())) {
    throw new Error(`非法 target-date: ${targetDateRaw}，应为 YYYY-MM-DD`);
  }

  return {
    headed: !args.includes('--headless'),
    waitUntilNine: !args.includes('--skip-wait-until-9'),
    keepalive: args.includes('--keepalive'),
    targetDateRaw,
    explicitTargetDate,
  };
}

async function main() {
  const opts = parseArgs();
  const runId = timestamp();
  const logger = createLogger(path.join(LOG_DIR, `${runId}-booking.log`));
  const { context, page } = await launchVenueContext({ headless: !opts.headed });

  try {
    logger.log('Venue 预约脚本启动。');
    if (opts.targetDateRaw) {
      logger.log(`本次使用显式目标日期: ${opts.targetDateRaw}`);
    }
    await injectHelper(page, logger);

    const taskState = getTaskState();
    if (taskState?.status && taskState.status !== 'ready_for_booking' && taskState.status !== 'booking_done') {
      logger.log(`当前 task-state 不是 ready_for_booking:${JSON.stringify({ status: taskState?.status, phase: taskState?.phase, currentUrl: taskState?.currentUrl })}`);
    }

    const loggedIn = await ensureLoggedIn(page, logger);
    if (!loggedIn) {
      await dumpDebugArtifacts(page, runId, 'auth-invalid', logger);
      throw new Error('当前登录态无效,请先运行登录/验卡流程。');
    }

    if (opts.keepalive && opts.waitUntilNine) {
      logger.log('进入预约前保活模式。');
      const target = new Date();
      target.setHours(9, 0, 0, 0);
      while (Date.now() < target.getTime() - 5000) {
        await keepAlive(page, logger);
        await page.waitForTimeout(60 * 1000);
      }
      logger.log('保活结束,进入关键点击窗口。');
    }

    if (opts.waitUntilNine) {
      await waitUntilNineAM(logger);
    }

    resetTaskStateForNewRun({ status: 'running', phase: 'booking_running', currentUrl: page.url(), error: null });

    const entryResult = await enterBookingFromHome(page, logger);
    saveTaskState({ status: 'running', phase: 'booking_entry_done', currentUrl: page.url(), entryResult });
    await saveScreenshot(page, runId, 'entry-flow', logger);

    const citySwitched = await switchCityToShanghai(page, logger);
    saveTaskState({ status: 'running', phase: 'booking_city_switched', currentUrl: page.url(), citySwitched });
    await page.waitForTimeout(1200);
    await saveScreenshot(page, runId, 'after-city-switch', logger);

    await clickHotel(page, logger);
    saveTaskState({ status: 'running', phase: 'booking_hotel_clicked', currentUrl: page.url(), hotel: '上海HotelA酒店' });
    await page.waitForTimeout(1200);
    await saveScreenshot(page, runId, 'after-hotel-click', logger);

    await closeKnownPopups(page, logger);
    const timePickerOpened = await openTimePicker(page, logger);
    saveTaskState({ status: 'running', phase: 'booking_time_picker_opened', currentUrl: page.url(), timePickerOpened });
    await page.waitForTimeout(600);

    const dateTimeResult = await pickDateAndTime(page, logger, opts.explicitTargetDate);
    saveTaskState({ status: 'running', phase: 'booking_time_selected', currentUrl: page.url(), dateTimeResult, targetDate: opts.targetDateRaw || null });
    await page.waitForTimeout(1000);
    await saveScreenshot(page, runId, 'after-time-select', logger);

    const bookingResult = await clickBookingFlow(page, logger, {
      hotelName: '上海HotelA酒店',
      targetDateLabel: formatTargetDateLabel(opts.explicitTargetDate || getTargetBookingDate()),
    });
    await page.waitForTimeout(1500);
    await saveScreenshot(page, runId, 'after-booking-flow', logger);
    await dumpStorageState(context, logger);
    logger.log(`最终 URL: ${page.url()}`);

    // 步骤 18 由于未用订单会显示错误，这是已知现象
    if (bookingResult.errorPopup) {
      saveTaskState({
        status: 'booking_done',
        phase: 'booking_known_error',
        currentUrl: page.url(),
        bookingResult,
        note: '由于存在未使用订单，预定步骤显示错误。这是已知现象，不作为 blocking failure。',
      });
      logger.log('预定流程已完成。由于存在未使用订单，预定步骤显示错误（已知现象）。');
    } else {
      saveTaskState({
        status: 'booking_done',
        phase: bookingResult.verified === true ? 'booking_runner_finished' : 'booking_unverified',
        currentUrl: page.url(),
        bookingResult,
      });
    }

    if (!citySwitched || !timePickerOpened || !dateTimeResult.date || !dateTimeResult.time || !dateTimeResult.confirm || bookingResult.booked === 'not-found') {
      await dumpDebugArtifacts(page, runId, 'booking-incomplete', logger);
      logger.log('本次未完整打通预订链路，已输出调试快照。');
    } else if (bookingResult.verified !== true && !bookingResult.errorPopup) {
      logger.log('订单没有得到真实终态证据，本轮不得报告预订成功。');
    }

    logger.log('预约流程执行结束。');
  } catch (err) {
    saveTaskState({ status: 'error', phase: 'booking_error', error: err.message });
    await dumpDebugArtifacts(page, runId, 'booking-failure', logger).catch(() => null);
    throw err;
  } finally {
    await context.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
