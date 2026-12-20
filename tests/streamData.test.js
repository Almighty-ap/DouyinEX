import test from "node:test";
import assert from "node:assert/strict";
import {
  STREAM_QUALITY_ORDER,
  PLAYER_SWITCH_METHODS,
  CATCHUP_START_THRESHOLD_SEC,
  CATCHUP_STOP_THRESHOLD_SEC,
  CATCHUP_RATE,
  NORMAL_RATE,
  normalizeVCodec,
  parseSdkParams,
  parseStreamDataJson,
  parseStreamUrlObject,
  parseRoomEnterStreamData,
  extractRichStreamFromPaceF,
  resolveStreamBundle,
  pickStreamVariant,
  getAudioOnlyStream,
  detectPlayerSwitchMethods,
  detectPlayerSwitchMethod,
  buildPotPlayerUrl,
  buildFfmpegCommand,
  isMediaStreamVideo,
  computeBufferLatency,
  formatLatencyText,
  detectUserConfiguredSpeed,
  stepSmoothCatchup,
  createSmoothCatchupMachine,
} from "../src/lib/streamData.js";
import { createRegistry } from "../src/core/registry.js";
import { createEventBus } from "../src/core/eventBus.js";
import streamProModule from "../src/packages/StreamPro/module.js";
import audioLineModule, {
  enableAudioLine,
  disableAudioLine,
  getAudioLineState,
} from "../src/packages/AudioLine/module.js";
import syncTimeProModule, {
  getSyncTimeTelemetry,
} from "../src/packages/SyncTimePro/module.js";
import legacyStreamModules from "../src/packages/Stream/module.js";
import legacyPlayerModules from "../src/packages/Player/module.js";

function makeFullSdkStreamData(prefix = "cam1") {
  return JSON.stringify({
    common: { session_id: `sess_${prefix}` },
    data: {
      origin: {
        main: {
          flv: `https://pull-flv-main.example/${prefix}_origin.flv?k=1`,
          hls: `https://pull-hls-main.example/${prefix}_origin.m3u8?k=1`,
          sdk_params: JSON.stringify({
            VCodec: "h265",
            resolution: "1920x1080",
            vbitrate: 6500,
            fps: 60,
          }),
        },
        backup: {
          flv: `https://pull-flv-bak.example/${prefix}_origin.flv?k=1`,
          hls: `https://pull-hls-bak.example/${prefix}_origin.m3u8?k=1`,
          sdk_params: JSON.stringify({ VCodec: "h264", resolution: "1920x1080" }),
        },
      },
      uhd: {
        main: {
          flv: `https://pull-flv-main.example/${prefix}_uhd.flv`,
          hls: `https://pull-hls-main.example/${prefix}_uhd.m3u8`,
          sdk_params: JSON.stringify({ VCodec: "bytevc1", resolution: "1920x1080" }),
        },
        backup: {
          flv: `https://pull-flv-bak.example/${prefix}_uhd.flv`,
          sdk_params: JSON.stringify({ VCodec: "bytevc0" }),
        },
      },
      hd: {
        main: {
          flv: `https://pull-flv-main.example/${prefix}_hd.flv`,
          hls: `https://pull-hls-main.example/${prefix}_hd.m3u8`,
          sdk_params: JSON.stringify({ VCodec: "h264" }),
        },
      },
      sd: {
        main: {
          flv: `https://pull-flv-main.example/${prefix}_sd.flv`,
          sdk_params: JSON.stringify({ VCodec: "avc1" }),
        },
      },
      ld: {
        main: {
          flv: `https://pull-flv-main.example/${prefix}_ld.flv`,
          hls: `https://pull-hls-main.example/${prefix}_ld.m3u8`,
          sdk_params: JSON.stringify({ VCodec: "h264" }),
        },
      },
      ao: {
        main: {
          flv: `https://pull-flv-main.example/${prefix}_ao.flv`,
          hls: `https://pull-hls-main.example/${prefix}_ao.m3u8`,
          sdk_params: JSON.stringify({ VCodec: "" }),
        },
        backup: {
          flv: `https://pull-flv-bak.example/${prefix}_ao.flv`,
        },
      },
    },
  });
}

// ==================== 1. stream_data JSON 与 VCodec 解析 ====================

test("parseStreamDataJson 深度解析全档位 (origin/uhd/hd/sd/ld/ao)、main/backup 与 VCodec", () => {
  const parsed = parseStreamDataJson(makeFullSdkStreamData("room1"));
  assert.ok(parsed);
  assert.deepEqual(parsed.orderedQualities, [...STREAM_QUALITY_ORDER]);
  assert.equal(parsed.hasBackupLine, true);

  assert.equal(parsed.qualities.origin.label, "原画");
  assert.equal(parsed.qualities.origin.lines.main.vcodec, "H265");
  assert.equal(parsed.qualities.origin.lines.main.resolution, "1920x1080");
  assert.equal(parsed.qualities.origin.lines.main.bitrate, 6500);
  assert.equal(parsed.qualities.origin.lines.main.fps, 60);
  assert.equal(parsed.qualities.origin.lines.backup.vcodec, "H264");
  assert.equal(
    parsed.qualities.origin.lines.backup.hls,
    "https://pull-hls-bak.example/room1_origin.m3u8?k=1"
  );

  // ByteDance 内部编解码名称映射：bytevc1 -> H265，bytevc0 -> H264
  assert.equal(parsed.qualities.uhd.lines.main.vcodec, "H265");
  assert.equal(parsed.qualities.uhd.lines.backup.vcodec, "H264");
  assert.equal(parsed.qualities.sd.lines.main.vcodec, "H264");
  assert.equal(parsed.qualities.ld.label, "流畅");

  // ao 纯音频档位标记
  assert.equal(parsed.qualities.ao.isAudioOnly, true);
  assert.equal(parsed.qualities.ao.label, "纯音频");
  assert.equal(parsed.qualities.ao.lines.main.flv, "https://pull-flv-main.example/room1_ao.flv");
  assert.equal(parsed.qualities.ao.lines.backup.flv, "https://pull-flv-bak.example/room1_ao.flv");
});

test("normalizeVCodec 与 parseSdkParams 兼容大小写、别名及异常 JSON", () => {
  assert.equal(normalizeVCodec("hevc"), "H265");
  assert.equal(normalizeVCodec("H.265"), "H265");
  assert.equal(normalizeVCodec("bytevc1"), "H265");
  assert.equal(normalizeVCodec("avc"), "H264");
  assert.equal(normalizeVCodec("bytevc0"), "H264");
  assert.equal(normalizeVCodec("av01"), "AV1");
  assert.equal(normalizeVCodec(""), null);

  assert.equal(parseSdkParams("{invalid json").vcodec, null);
  assert.equal(parseSdkParams({ VCodec: "H265", fps: 50 }).fps, 50);
  assert.equal(parseStreamDataJson("{broken"), null);
});

// ==================== 2. pull_datas 双流解析与 roomEnter / paceF 回退 ====================

test("parseStreamUrlObject 支持 pull_data + pull_datas 双流独立解析并自动去重", () => {
  const primaryJson = makeFullSdkStreamData("cam_main");
  const secondaryJson = makeFullSdkStreamData("cam_sub");

  const streamUrl = {
    live_core_sdk_data: {
      pull_data: {
        options: { default_quality: { sdk_key: "uhd" } },
        stream_data: primaryJson,
      },
      pull_datas: {
        stream_primary_dup: {
          stream_data: primaryJson, // 与 pull_data 完全相同，应自动去重
        },
        stream_vertical: {
          label: "竖屏机位",
          options: { default_quality: { sdk_key: "origin" } },
          stream_data: secondaryJson,
        },
      },
    },
    flv_pull_url: {
      FULL_HD1: "https://legacy-should-not-overwrite.example/origin.flv",
    },
  };

  const bundle = parseStreamUrlObject(streamUrl, { webRid: "888666" });
  assert.ok(bundle);
  assert.equal(bundle.hasDualStream, true);
  assert.equal(bundle.streams.length, 2);
  assert.equal(bundle.defaultQuality, "uhd");
  // 不应被传统 flv_pull_url 覆写更丰富的 SDK URL
  assert.equal(
    bundle.qualities.origin.lines.main.flv,
    "https://pull-flv-main.example/cam_main_origin.flv?k=1"
  );

  // 切换到第二机位
  const subPicked = pickStreamVariant(bundle, {
    streamId: "stream_vertical",
    quality: "origin",
    line: "backup",
    protocol: "hls",
  });
  assert.ok(subPicked);
  assert.equal(subPicked.streamLabel, "竖屏机位");
  assert.equal(subPicked.url, "https://pull-hls-bak.example/cam_sub_origin.m3u8?k=1");
  assert.equal(subPicked.vcodec, "H264");

  // 仅存在 pull_datas（无 pull_data）时同样可正常解析双流
  const pullDatasOnly = parseStreamUrlObject({
    live_core_sdk_data: {
      pull_datas: {
        s1: { stream_data: primaryJson },
        s2: { stream_data: secondaryJson },
      },
    },
  });
  assert.equal(pullDatasOnly.streams.length, 2);
  assert.equal(pullDatasOnly.hasDualStream, true);
});

test("resolveStreamBundle 优先 roomEnter 实时/缓存数据，未命中无缝回退 __pace_f 且防跨房串流", () => {
  const enterPayload = {
    status_code: 0,
    data: {
      enter_room_id: "73990011",
      user: { nickname: "测试主播" },
      data: [
        {
          id_str: "73990011",
          title: "高能直播间",
          stream_url: {
            live_core_sdk_data: {
              pull_data: { stream_data: makeFullSdkStreamData("enter_123") },
            },
          },
        },
      ],
    },
  };

  const cachedEntry = {
    webRid: "123456",
    url: "/webcast/room/web/enter/?web_rid=123456",
    payload: enterPayload,
    capturedAt: 1700000000000,
  };

  const legacyPace = [
    [
      1,
      `d:${JSON.stringify({
        roomStore: {
          roomInfo: {
            web_rid: "654321",
            room: {
              stream_url: {
                flv_pull_url: {
                  FULL_HD1: "https://ssr.example/654321_origin.flv",
                  HD1: "https://ssr.example/654321_uhd.flv",
                },
                hls_pull_url_map: {
                  FULL_HD1: "https://ssr.example/654321_origin.m3u8",
                },
              },
            },
          },
        },
      })}`,
    ],
  ];

  // 1. 命中 roomEnter 主真源
  const fromEnter = resolveStreamBundle({
    cachedRoomEnter: cachedEntry,
    paceF: legacyPace,
    webRid: "123456",
  });
  assert.equal(fromEnter.source, "roomEnter");
  assert.equal(fromEnter.anchorName, "测试主播");
  assert.equal(fromEnter.roomTitle, "高能直播间");
  assert.equal(fromEnter.qualities.origin.lines.main.vcodec, "H265");

  // 2. webRid 切换到 654321：自动跳过不匹配的旧缓存 123456，回退到 SSR __pace_f
  const fromPace = resolveStreamBundle({
    cachedRoomEnter: cachedEntry,
    paceF: legacyPace,
    webRid: "654321",
  });
  assert.equal(fromPace.source, "paceF");
  assert.equal(fromPace.qualities.origin.lines.main.flv, "https://ssr.example/654321_origin.flv");
  assert.equal(fromPace.qualities.uhd.lines.main.flv, "https://ssr.example/654321_uhd.flv");

  // 3. webRid 切到未知房间 999999：拒绝串用 654321 的流
  const mismatch = extractRichStreamFromPaceF(legacyPace, "999999");
  assert.equal(mismatch, null);

  // 4. 无 roomInfo 外壳的扁平列表结构无缝回退至 src/lib/stream.js extractStreamFromPaceF
  const flatPace = [
    [
      1,
      JSON.stringify({
        cards: [
          {
            web_rid: "5002",
            room: {
              stream_url: {
                flv_pull_url: { FULL_HD1: "https://flat.example/5002_origin.flv" },
                hls_pull_url_map: { FULL_HD1: "https://flat.example/5002_origin.m3u8" },
              },
            },
          },
        ],
      }),
    ],
  ];
  const fromFlat = extractRichStreamFromPaceF(flatPace, "5002");
  assert.ok(fromFlat);
  assert.equal(fromFlat.source, "paceF-fallback");
  assert.equal(fromFlat.qualities.origin.lines.main.flv, "https://flat.example/5002_origin.flv");
});

test("getAudioOnlyStream 与 detectPlayerSwitchMethod 匹配真实 C5 原型方法并拒绝 playNext", () => {
  const bundle = parseRoomEnterStreamData(makeFullSdkStreamData("ao_room"));
  const aoMain = getAudioOnlyStream(bundle, "main");
  assert.equal(aoMain.line, "main");
  assert.equal(aoMain.protocol, "flv");
  assert.equal(aoMain.url, "https://pull-flv-main.example/ao_room_ao.flv");

  const aoBak = getAudioOnlyStream(bundle, "backup");
  assert.equal(aoBak.line, "backup");
  assert.equal(aoBak.url, "https://pull-flv-bak.example/ao_room_ao.flv");

  assert.deepEqual([...PLAYER_SWITCH_METHODS], [
    "seamlessSwitch",
    "playStream",
    "switchURL",
    "switchSrc",
  ]);
  assert.equal(PLAYER_SWITCH_METHODS.includes("playNext"), false);

  assert.equal(detectPlayerSwitchMethod(null), null);
  assert.equal(detectPlayerSwitchMethod({ refresh() {}, getBufferedRange() {} }), null);

  // 严格拒绝不可靠的 playNext（无论挂载在 proxy 还是 proxy.player 上）
  assert.equal(detectPlayerSwitchMethod({ playNext() {} }), null);
  assert.equal(detectPlayerSwitchMethod({ player: { playNext() {} } }), null);

  // 真实 C5 `_player.proxy` 原型链：优先识别 seamlessSwitch，并按序枚举 [seamlessSwitch, playStream]
  const c5Proto = {
    seamlessSwitch() {},
    playStream() {},
    getBufferedRange() {},
    refresh() {},
  };
  const c5Proxy = Object.create(c5Proto);
  const foundC5 = detectPlayerSwitchMethod(c5Proxy);
  assert.equal(foundC5.name, "seamlessSwitch");
  assert.equal(foundC5.fn, c5Proto.seamlessSwitch);
  assert.equal(foundC5.target, c5Proxy);
  assert.deepEqual(
    detectPlayerSwitchMethods(c5Proxy).map((m) => m.name),
    ["seamlessSwitch", "playStream"]
  );

  // 仅暴露 playStream 原型方法时可准确命中
  const playStreamOnly = Object.create({ playStream() {}, refresh() {} });
  assert.equal(detectPlayerSwitchMethod(playStreamOnly).name, "playStream");

  // 传统 switchURL / switchSrc 兼容保留
  const fnSwitch = () => {};
  const foundUrl = detectPlayerSwitchMethod({ switchURL: fnSwitch });
  assert.equal(foundUrl.name, "switchURL");
  assert.equal(foundUrl.fn, fnSwitch);

  const foundSrc = detectPlayerSwitchMethod({ player: { switchSrc() {} } });
  assert.equal(foundSrc.name, "switchSrc");

  // Proxy.revocable 撤销后安全返回 null 不抛异常
  const revocable = Proxy.revocable({ seamlessSwitch() {} }, {});
  revocable.revoke();
  assert.equal(detectPlayerSwitchMethod(revocable.proxy), null);
});

test("AudioLine enableAudioLine 安全拦截切流抛错/rejected Promise 并降级 Tier 2，成功时才标记已验证", async () => {
  const bus = createEventBus();
  const toasts = [];
  bus.on("ui:toast", (payload) => toasts.push(payload));

  const enterEntry = {
    webRid: "609318463258",
    payload: {
      data: {
        data: [
          {
            id_str: "998877",
            title: "测试房",
            stream_url: {
              live_core_sdk_data: {
                pull_data: { stream_data: makeFullSdkStreamData("ao_fallback") },
              },
            },
          },
        ],
      },
    },
  };

  // 场景 1：seamlessSwitch 同步抛错 + playStream 返回 rejected Promise -> 自动优雅降级至 Tier 2
  const ac1 = new AbortController();
  const cleanups1 = [];
  const called1 = [];
  const failingProxy = Object.create({
    seamlessSwitch(url) {
      called1.push(["seamlessSwitch", url]);
      throw new Error("invalid config object");
    },
    playStream(url) {
      called1.push(["playStream", url]);
      return Promise.reject(new Error("unsupported format"));
    },
  });

  audioLineModule.mount({
    webRid: "609318463258",
    signal: ac1.signal,
    eventBus: bus,
    earlyHooks: {
      getCachedRoomEnter: () => enterEntry,
    },
    player: {
      getPlayerProxy: () => failingProxy,
    },
    setInterval: () => null,
    onCleanup: (fn) => cleanups1.push(fn),
  });

  const okFallback = await enableAudioLine();
  assert.equal(okFallback, true);
  assert.equal(called1.length, 2);
  assert.equal(called1[0][0], "seamlessSwitch");
  assert.equal(called1[1][0], "playStream");

  const stFallback = getAudioLineState();
  assert.equal(stFallback.active, true);
  assert.equal(stFallback.mode, "fallback");
  assert.equal(stFallback.switchVerified, false);
  assert.ok(stFallback.lastSwitchError.includes("playStream"));
  assert.equal(audioLineModule.toolbar[0].getBadge(), "低清");

  await disableAudioLine(null, { silent: true });
  ac1.abort();
  cleanups1.forEach((fn) => fn());

  // 场景 2：seamlessSwitch 返回 resolved Promise -> 验证通过进入真纯音频 ao 模式
  const ac2 = new AbortController();
  const cleanups2 = [];
  let switchedToUrl = "";
  const okProxy = Object.create({
    seamlessSwitch(url) {
      switchedToUrl = url;
      return Promise.resolve(true);
    },
    playStream() {
      throw new Error("should not be reached");
    },
  });

  audioLineModule.mount({
    webRid: "609318463258",
    signal: ac2.signal,
    eventBus: bus,
    earlyHooks: {
      getCachedRoomEnter: () => enterEntry,
    },
    player: {
      getPlayerProxy: () => okProxy,
    },
    setInterval: () => null,
    onCleanup: (fn) => cleanups2.push(fn),
  });

  const okAo = await enableAudioLine();
  assert.equal(okAo, true);
  assert.equal(switchedToUrl, "https://pull-flv-main.example/ao_fallback_ao.flv");

  const stAo = getAudioLineState();
  assert.equal(stAo.active, true);
  assert.equal(stAo.mode, "ao");
  assert.equal(stAo.switchedMethod, "seamlessSwitch");
  assert.equal(stAo.switchVerified, true);
  assert.equal(audioLineModule.toolbar[0].getBadge(), "ao");

  await disableAudioLine(null, { silent: true });
  ac2.abort();
  cleanups2.forEach((fn) => fn());
});

// ==================== 3. PotPlayer 协议链接与 FFmpeg 命令转义 ====================

test("buildPotPlayerUrl 与 buildFfmpegCommand 正确生成链接与 Referer 转义命令", () => {
  const flvUrl = "https://pull-flv.example/live/stream.flv?expire=170000&sign=abc";
  const hlsUrl = "https://pull-hls.example/live/stream.m3u8?expire=170000";

  assert.equal(buildPotPlayerUrl(flvUrl), `potplayer://${flvUrl}`);
  assert.equal(buildPotPlayerUrl("javascript:alert(1)"), "");
  assert.equal(buildPotPlayerUrl(""), "");

  // 默认 FLV 命令格式
  const cmdFlv = buildFfmpegCommand(flvUrl, { webRid: "123456" });
  assert.equal(
    cmdFlv,
    `ffmpeg -headers "Referer: https://live.douyin.com/\\r\\n" -i "${flvUrl}" -c copy "douyin_123456.flv"`
  );

  // HLS 自动选 .ts 扩展名
  const cmdHls = buildFfmpegCommand(hlsUrl, { webRid: "room/01?bad", protocol: "hls" });
  assert.equal(
    cmdHls,
    `ffmpeg -headers "Referer: https://live.douyin.com/\\r\\n" -i "${hlsUrl}" -c copy "douyin_room_01_bad.ts"`
  );

  // Referer CRLF 注入与 URL 双引号转义防护
  const injectedReferer = 'https://live.douyin.com/\r\nX-Evil: injected"';
  const quotedUrl = 'https://pull.example/a"b.flv';
  const safeCmd = buildFfmpegCommand(quotedUrl, {
    webRid: "7788",
    referer: injectedReferer,
  });
  assert.ok(safeCmd.includes('-headers "Referer: https://live.douyin.com/\\r\\n"'));
  assert.ok(!safeCmd.includes("X-Evil"));
  assert.ok(safeCmd.includes('-i "https://pull.example/a\\"b.flv"'));
  assert.equal(buildFfmpegCommand("ftp://bad.example/a.flv"), "");
});

// ==================== 4. 缓冲延迟与平滑追帧迟滞状态机 ====================

test("computeBufferLatency 与 formatLatencyText 支持 proxy.getBufferedRange() 与 WebCodecs MediaStream 实时流 HUD", () => {
  const mockVideo = {
    currentTime: 100.2,
    buffered: {
      length: 2,
      end(idx) {
        return idx === 1 ? 102.0 : 50.0;
      },
    },
  };
  const res = computeBufferLatency(mockVideo);
  assert.equal(res.valid, true);
  assert.equal(res.source, "video");
  assert.equal(res.isMediaStream, false);
  assert.ok(Math.abs(res.latencySec - 1.8) < 1e-6);
  assert.equal(formatLatencyText(res.latencySec), "1.8s");

  // 优先读取 C5 proxy.getBufferedRange() 返回的有效 [start, end] 区间
  const proxyWithRange = {
    coreType: "mse",
    getBufferedRange: () => [95.0, 102.6],
  };
  const fromProxy = computeBufferLatency(
    { currentTime: 100.2, buffered: { length: 0 } },
    proxyWithRange
  );
  assert.equal(fromProxy.valid, true);
  assert.equal(fromProxy.source, "proxy");
  assert.ok(Math.abs(fromProxy.latencySec - 2.4) < 1e-6);
  assert.equal(formatLatencyText(fromProxy.latencySec, fromProxy), "2.4s");

  // 2026 WebCodecs MediaStream：video.srcObject 非空、buffered.length === 0、proxy.getBufferedRange() 返回 [0, 0] -> 显示「实时流」
  const mediaStreamVideo = {
    srcObject: { id: "ms-track-1" },
    currentTime: 42.5,
    buffered: { length: 0 },
  };
  const mediaStreamProxy = {
    coreType: "mediastream",
    getBufferedRange: () => [0, 0],
  };
  assert.equal(isMediaStreamVideo(mediaStreamVideo, mediaStreamProxy), true);
  const msRes = computeBufferLatency(mediaStreamVideo, mediaStreamProxy);
  assert.equal(msRes.valid, false);
  assert.equal(msRes.isMediaStream, true);
  assert.equal(msRes.source, "mediastream");
  assert.equal(formatLatencyText(msRes.latencySec, msRes), "实时流");

  // 仅通过 proxy.coreType === "mediastream" 也能准确识别实时流
  const proxyOnlyMs = computeBufferLatency(
    { currentTime: 10, buffered: { length: 0 } },
    { coreType: "mediastream", getBufferedRange: () => [0, 0] }
  );
  assert.equal(proxyOnlyMs.isMediaStream, true);
  assert.equal(formatLatencyText(proxyOnlyMs.latencySec, proxyOnlyMs), "实时流");

  // 非 MediaStream 且无缓冲时保持 "--"
  const emptyMse = computeBufferLatency({ buffered: { length: 0 }, currentTime: 10 });
  assert.equal(emptyMse.valid, false);
  assert.equal(emptyMse.isMediaStream, false);
  assert.equal(formatLatencyText(emptyMse.latencySec, emptyMse), "--");
  assert.equal(formatLatencyText(null), "--");
});

test("平滑追帧状态机：>3.0s 切 1.25×、<1.0s 恢复 1.0×、1.0–3.0s 迟滞区保持原态", () => {
  const machine = createSmoothCatchupMachine();
  assert.equal(CATCHUP_START_THRESHOLD_SEC, 3.0);
  assert.equal(CATCHUP_STOP_THRESHOLD_SEC, 1.0);
  assert.equal(CATCHUP_RATE, 1.25);
  assert.equal(NORMAL_RATE, 1.0);

  // 空闲态：迟滞区 [1.0, 3.0]（含严格边界 3.0）保持空闲不触发
  let s = machine.step({ enabled: true, latencySec: 1.8, currentRate: 1.0 });
  assert.equal(s.active, false);
  assert.equal(s.rate, null);
  assert.equal(s.changed, false);

  s = machine.step({ enabled: true, latencySec: 3.0, currentRate: 1.0 });
  assert.equal(s.active, false);
  assert.equal(s.rate, null);

  // 严格 > 3.0s：切 1.25× 追帧
  s = machine.step({ enabled: true, latencySec: 3.05, currentRate: 1.0 });
  assert.equal(s.active, true);
  assert.equal(s.rate, 1.25);
  assert.equal(s.changed, true);
  assert.equal(s.reason, "engage");

  // 追帧态落入迟滞区 1.0–3.0s（含严格边界 1.0）：保持 1.25× 继续追帧
  s = machine.step({ enabled: true, latencySec: 2.2, currentRate: 1.25 });
  assert.equal(s.active, true);
  assert.equal(s.rate, 1.25);
  assert.equal(s.changed, false);
  assert.equal(s.reason, "hold");

  s = machine.step({ enabled: true, latencySec: 1.0, currentRate: 1.25 });
  assert.equal(s.active, true);
  assert.equal(s.rate, 1.25);

  // 严格 < 1.0s：恢复 1.0×
  s = machine.step({ enabled: true, latencySec: 0.95, currentRate: 1.25 });
  assert.equal(s.active, false);
  assert.equal(s.rate, 1.0);
  assert.equal(s.changed, true);
  assert.equal(s.reason, "caught-up");

  // 恢复空闲态后再次位于迟滞区 2.0s：保持空闲不震荡
  s = machine.step({ enabled: true, latencySec: 2.0, currentRate: 1.0 });
  assert.equal(s.active, false);
  assert.equal(s.rate, null);
});

test("平滑追帧礼让 PlaybackControl 手动倍速，关闭/暂停时安全恢复 1.0×", () => {
  // 用户已通过 PlaybackControl 选择 1.5x（settings 与 video.dataset.dyexPlaybackRate 均识别）：绝不覆写
  assert.equal(detectUserConfiguredSpeed({ playbackRate: 1.5 }), 1.5);
  assert.equal(
    detectUserConfiguredSpeed({}, { dataset: { dyexPlaybackRate: "1.25" } }),
    1.25
  );
  const s1 = stepSmoothCatchup(
    { active: false },
    { enabled: true, latencySec: 5.0, currentRate: 1.5, userSpeed: 1.5 }
  );
  assert.equal(s1.active, false);
  assert.equal(s1.rate, null);
  assert.equal(s1.reason, "user-speed");

  // 运行时未传 userSpeed 但 video.playbackRate 已被用户手动设为 0.75x：同样礼让
  const s2 = stepSmoothCatchup(
    { active: false },
    { enabled: true, latencySec: 4.2, currentRate: 0.75 }
  );
  assert.equal(s2.active, false);
  assert.equal(s2.rate, null);

  // 追帧中途用户手动改为 2.0x：立即交还控制权，绝不把 2.0x 重置成 1.0x
  const s3 = stepSmoothCatchup(
    { active: true },
    { enabled: true, latencySec: 0.5, currentRate: 2.0 }
  );
  assert.equal(s3.active, false);
  assert.equal(s3.rate, null);
  assert.equal(s3.reason, "user-override");

  // 追帧中途关闭平滑追帧开关：安全恢复 1.0x
  const s4 = stepSmoothCatchup(
    { active: true },
    { enabled: false, latencySec: 2.5, currentRate: 1.25 }
  );
  assert.equal(s4.active, false);
  assert.equal(s4.rate, 1.0);
  assert.equal(s4.changed, true);
  assert.equal(s4.reason, "disabled-restore");

  // 追帧中途暂停：安全恢复 1.0x
  const s5 = stepSmoothCatchup(
    { active: true },
    { enabled: true, latencySec: 2.5, currentRate: 1.25, paused: true }
  );
  assert.equal(s5.active, false);
  assert.equal(s5.rate, 1.0);
  assert.equal(s5.changed, true);
  assert.equal(s5.reason, "paused-restore");
});

// ==================== 5. 模块注册表取代与元信息校验 ====================

test("StreamPro / AudioLine / SyncTimePro 声明契约与 replaces 取代关系正确", () => {
  const registry = createRegistry([
    ...legacyStreamModules,
    ...legacyPlayerModules,
    streamProModule,
    audioLineModule,
    syncTimeProModule,
  ]);

  assert.equal(registry.isActive("stream-pro"), true);
  assert.equal(registry.isPreempted("legacy-stream-copy"), true);
  assert.equal(registry.isActive("legacy-stream-copy"), false);

  assert.equal(registry.isActive("sync-time-pro"), true);
  assert.equal(registry.isPreempted("legacy-sync-time"), true);
  assert.equal(registry.isActive("legacy-sync-time"), false);

  assert.equal(registry.isActive("audio-line"), true);

  // toolbar 项正确注册
  const toolbarIds = registry.getToolbarItems("room").map((it) => it.id);
  assert.ok(toolbarIds.includes("audio-line:toggle"));
  assert.ok(toolbarIds.includes("sync-time-pro:sync"));

  // smoothCatchup 默认关闭
  assert.equal(registry.getSettingsSchema().smoothCatchup.default, false);
});

test("SyncTimePro mount 响应 sync:now 事件：重置 1.25× 追帧、调用 proxy.refresh()、触发 toast 并随 signal 清理", () => {
  const bus = createEventBus();
  const ac = new AbortController();
  const cleanups = [];
  let refreshCount = 0;
  const toasts = [];

  bus.on("ui:toast", (payload) => toasts.push(payload));

  const mockVideo = {
    playbackRate: 1.0,
    paused: false,
    currentTime: 100.0,
    buffered: {
      length: 1,
      end: () => 104.5, // > 3.0s，触发平滑追帧 1.25×
    },
  };

  const mockCtx = {
    signal: ac.signal,
    eventBus: bus,
    player: {
      getVideo: () => mockVideo,
      getPlayerProxy: () => ({
        refresh() {
          refreshCount += 1;
        },
      }),
    },
    getSettings: () => ({ smoothCatchup: true }),
    onSettingChange: () => () => {},
    setInterval: () => null,
    onCleanup: (fn) => cleanups.push(fn),
  };

  syncTimeProModule.mount(mockCtx);
  // 首帧采样延迟 4.5s > 3.0s -> 应已切至 1.25×
  assert.equal(mockVideo.playbackRate, 1.25);
  assert.equal(bus.listenerCount("sync:now"), 1);

  // 触发 Alt+R 派发的 sync:now
  mockVideo.currentTime = 104.2; // 同步后延迟回到 0.3s
  bus.emit("sync:now");
  assert.equal(refreshCount, 1);
  assert.equal(mockVideo.playbackRate, 1.0);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, "success");

  // 1500ms 冷却期内重复触发不再重复 refresh
  bus.emit("sync:now");
  assert.equal(refreshCount, 1);
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].type, "info");

  // 卸载清理后取消监听
  ac.abort();
  cleanups.forEach((fn) => fn());
  assert.equal(bus.listenerCount("sync:now"), 0);
});

test("SyncTimePro mount 在 WebCodecs MediaStream 下展示「实时流」、禁用 1.25× 追帧并支持 proxy.getBufferedRange() 与点击同步", () => {
  const bus = createEventBus();
  const ac = new AbortController();
  const cleanups = [];
  let refreshCount = 0;
  let rangeReturn = [0, 0];

  const mockVideo = {
    srcObject: { id: "webcodecs-ms" },
    playbackRate: 1.0,
    paused: false,
    currentTime: 100.0,
    buffered: { length: 0 },
  };

  const mockProxy = {
    coreType: "mediastream",
    getBufferedRange: () => rangeReturn,
    refresh() {
      refreshCount += 1;
    },
  };

  syncTimeProModule.mount({
    signal: ac.signal,
    eventBus: bus,
    player: {
      getVideo: () => mockVideo,
      getPlayerProxy: () => mockProxy,
    },
    getSettings: () => ({ smoothCatchup: true }),
    onSettingChange: () => () => {},
    setInterval: () => null,
    onCleanup: (fn) => cleanups.push(fn),
  });

  // 1. MediaStream 且 getBufferedRange() === [0, 0] -> HUD 与工具栏徽标展示「实时流」，且绝不改 playbackRate
  const t1 = getSyncTimeTelemetry();
  assert.equal(t1.valid, false);
  assert.equal(t1.isMediaStream, true);
  assert.equal(t1.latencyText, "实时流");
  assert.equal(t1.catchingUp, false);
  assert.equal(mockVideo.playbackRate, 1.0);
  assert.equal(syncTimeProModule.toolbar[0].getBadge(), "实时流");

  // 2. 当 proxy.getBufferedRange() 返回有效区间 [98, 104.5] -> HUD 精准读取 4.5s，但 MediaStream 下仍不启用 1.25× 追帧
  rangeReturn = [98.0, 104.5];
  bus.emit("playback:rateChange");
  const t2 = getSyncTimeTelemetry();
  assert.equal(t2.valid, true);
  assert.equal(t2.bufferSource, "proxy");
  assert.equal(t2.latencyText, "4.5s");
  assert.equal(t2.catchingUp, false);
  assert.equal(mockVideo.playbackRate, 1.0);
  assert.equal(syncTimeProModule.toolbar[0].getBadge(), "4.5s");

  // 3. 点击同步 / sync:now 在 MediaStream 模式下照常调用 proxy.refresh()
  bus.emit("sync:now");
  assert.equal(refreshCount, 1);

  ac.abort();
  cleanups.forEach((fn) => fn());
  assert.equal(getSyncTimeTelemetry().isMediaStream, false);
});
