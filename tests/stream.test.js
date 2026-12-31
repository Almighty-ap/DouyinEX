import test from "node:test";
import assert from "node:assert/strict";
import * as streamMod from "../src/lib/stream.js";
import {
  extractJsonObject,
  extractStreamFromPaceF,
  parseStreamFromPaceF,
  parseStreamsFromRoomEnter,
  parseStreams,
  pickUrl,
  listQualities,
  collectRoomContextIds,
  resolveScopedPaceFStream,
} from "../src/lib/stream.js";

// 模拟 window.__pace_f：数据被拆成多段，且 stream_url 内含带括号的字符串
const pace = [
  [1, 'a:["$","$L1",null,{"x":1}]'],
  [
    1,
    'd:["$","$L12",null,{"state":{"roomStore":{"roomInfo":{"room":{"stream_url":{' +
      '"flv_pull_url":{"FULL_HD1":"http://a/or4.flv?s=1}{","HD1":"http://a/hd.flv","SD1":"http://a/ld.flv"},' +
      '"default_resolution":"HD1",' +
      '"hls_pull_url_map":{"HD1":"http://a/hd.m3u8"}' +
      '}}}}}}]',
  ],
];

function makeStreamUrl(prefix) {
  return {
    flv_pull_url: {
      FULL_HD1: `https://pull.example/${prefix}_origin.flv`,
      HD1: `https://pull.example/${prefix}_hd.flv`,
      SD1: `https://pull.example/${prefix}_sd.flv`,
    },
    hls_pull_url_map: {
      FULL_HD1: `https://pull.example/${prefix}_origin.m3u8`,
      HD1: `https://pull.example/${prefix}_hd.m3u8`,
    },
  };
}

test("extractJsonObject 能处理字符串内的花括号", () => {
  const text = pace[1][1];
  const obj = extractJsonObject(text, "stream_url");
  assert.equal(obj.flv_pull_url.FULL_HD1, "http://a/or4.flv?s=1}{");
  assert.equal(obj.default_resolution, "HD1");
});

test("extractJsonObject 找不到 key 返回 null，且跳过非对象值", () => {
  assert.equal(extractJsonObject("{}", "stream_url"), null);
  assert.deepEqual(
    extractJsonObject('{"stream_url":null,"other":{"a":1},"stream_url":{"ok":true}}', "stream_url"),
    { ok: true }
  );
});

test("parseStreams 解析 flv 与 hls", () => {
  const s = parseStreams(pace);
  assert.deepEqual(Object.keys(s.flv), ["FULL_HD1", "HD1", "SD1"]);
  assert.equal(s.hls.HD1, "http://a/hd.m3u8");
});

test("parseStreams 无数据返回 null", () => {
  assert.equal(parseStreams(undefined), null);
  assert.equal(parseStreams([[1, "nothing"]]), null);
});

test("pickUrl 默认取最高档，指定档位缺失时回退", () => {
  const s = parseStreams(pace);
  assert.equal(pickUrl(s, "flv").quality, "FULL_HD1");
  assert.equal(pickUrl(s, "flv", "SD2").quality, "FULL_HD1");
  assert.equal(pickUrl(s, "flv", "SD1").quality, "SD1");
  assert.equal(pickUrl(s, "hls").quality, "HD1");
  assert.equal(pickUrl(null), null);
});

test("listQualities 按清晰度从高到低", () => {
  const s = parseStreams(pace);
  assert.deepEqual(
    listQualities(s, "flv").map((q) => q.label),
    ["原画", "超清", "标清"]
  );
});

// ==================== BUG-2 多房间上下文精准提取测试 ====================

test("BUG-2: 存在前置侧边栏与尾部推荐直播间时，仍优先提取 roomInfo 当前房流（绝不盲取尾部）", () => {
  const multiRoomPace = [
    [
      1,
      `a:${JSON.stringify({
        sidebarRooms: [{ web_rid: "10001", room: { stream_url: makeStreamUrl("sidebar_before") } }],
      })}`,
    ],
    [
      1,
      `d:${JSON.stringify({
        state: {
          roomStore: {
            roomInfo: {
              web_rid: "20002",
              room: {
                id_str: "7300000020002",
                stream_url: makeStreamUrl("current_20002"),
              },
            },
          },
        },
      })}`,
    ],
    [
      1,
      `e:${JSON.stringify({
        recommendRooms: [
          { web_rid: "30003", room: { stream_url: makeStreamUrl("recommend_tail_1") } },
          { web_rid: "40004", room: { stream_url: makeStreamUrl("recommend_tail_2") } },
        ],
      })}`,
    ],
  ];

  // 指定 webRid
  const withRid = extractStreamFromPaceF(multiRoomPace, "20002");
  assert.equal(withRid.flv.FULL_HD1, "https://pull.example/current_20002_origin.flv");

  // 缺省 webRid（向后兼容调用）同样选择 roomInfo，不误取尾部 recommend_tail_2
  const withoutRid = parseStreamFromPaceF(multiRoomPace);
  assert.equal(withoutRid.flv.FULL_HD1, "https://pull.example/current_20002_origin.flv");
});

test("BUG-2: SPA 切房后 __pace_f 含旧房与新房两个 roomInfo 及尾部推荐房，精准命中目标房间", () => {
  const spaPace = [
    [
      1,
      `1:${JSON.stringify({
        roomStore: {
          webRid: "111111",
          roomInfo: {
            room: { id_str: "7001", stream_url: makeStreamUrl("old_room_111111") },
          },
        },
      })}`,
    ],
    [
      1,
      `2:${JSON.stringify({
        moreLive: [{ web_rid: "999901", stream_url: makeStreamUrl("rec_after_old") }],
      })}`,
    ],
    [
      1,
      `3:${JSON.stringify({
        roomStore: {
          webRid: "222222",
          roomInfo: {
            room: { id_str: "7002", stream_url: makeStreamUrl("new_room_222222") },
          },
        },
      })}`,
    ],
    [
      1,
      `4:${JSON.stringify({
        recommendList: [{ web_rid: "999902", room: { stream_url: makeStreamUrl("rec_tail_999902") } }],
      })}`,
    ],
  ];

  assert.equal(
    extractStreamFromPaceF(spaPace, "222222").flv.HD1,
    "https://pull.example/new_room_222222_hd.flv"
  );
  assert.equal(
    extractStreamFromPaceF(spaPace, "111111").flv.HD1,
    "https://pull.example/old_room_111111_hd.flv"
  );
  // 未传 webRid 时取最新 roomInfo（222222），且不误取尾部推荐房（999902）
  assert.equal(
    extractStreamFromPaceF(spaPace).flv.HD1,
    "https://pull.example/new_room_222222_hd.flv"
  );
  // 若已切至 333333 而 __pace_f 仅含旧房 111111/222222，拒绝返回旧房流
  assert.equal(extractStreamFromPaceF(spaPace, "333333"), null);
});

test("BUG-2: 支持按 web_rid 上下文在无 roomInfo 外壳的多房列表中精准提取", () => {
  const flatRoomsPace = [
    [
      1,
      JSON.stringify({
        cards: [
          { web_rid: "5001", room: { stream_url: makeStreamUrl("card_5001") } },
          { web_rid: "5002", room: { stream_url: makeStreamUrl("card_5002") } },
          { web_rid: "5003", room: { stream_url: makeStreamUrl("card_5003") } },
        ],
      }),
    ],
  ];

  assert.equal(
    extractStreamFromPaceF(flatRoomsPace, "5002").flv.FULL_HD1,
    "https://pull.example/card_5002_origin.flv"
  );
  assert.equal(extractStreamFromPaceF(flatRoomsPace, "9999"), null);
});

test("BUG-2: 最小未标 web_rid 的 roomInfo 夹具在传入 webRid 时仍平滑兼容", () => {
  const s = extractStreamFromPaceF(pace, "any_room_id");
  assert.equal(s.flv.HD1, "http://a/hd.flv");
});

test("BUG-2: 直接解析 /webcast/room/web/enter/ JSON 响应及 earlyHooks 缓存条目（含 sdk stream_data 兜底）", () => {
  const enterPayload = {
    status_code: 0,
    data: {
      enter_room_id: "73998877",
      data: [
        {
          id_str: "73998877",
          status: 2,
          stream_url: makeStreamUrl("enter_live"),
        },
      ],
    },
  };

  const direct = parseStreamsFromRoomEnter(enterPayload);
  assert.equal(direct.flv.FULL_HD1, "https://pull.example/enter_live_origin.flv");
  assert.equal(direct.hls.HD1, "https://pull.example/enter_live_hd.m3u8");

  // earlyHooks.getCachedRoomEnter() 返回的包装对象也可直接解析
  const cachedEntry = {
    webRid: "778899",
    url: "/webcast/room/web/enter/?web_rid=778899",
    payload: enterPayload,
    capturedAt: Date.now(),
  };
  assert.equal(
    extractStreamFromPaceF(cachedEntry, "778899").flv.SD1,
    "https://pull.example/enter_live_sd.flv"
  );

  // 仅存在 live_core_sdk_data.pull_data.stream_data 时自动提取
  const sdkOnlyPayload = {
    status_code: 0,
    data: {
      data: [
        {
          stream_url: {
            live_core_sdk_data: {
              pull_data: {
                stream_data: JSON.stringify({
                  data: {
                    origin: {
                      main: {
                        flv: "https://pull.example/sdk_origin.flv",
                        hls: "https://pull.example/sdk_origin.m3u8",
                      },
                    },
                    hd: {
                      main: {
                        flv: "https://pull.example/sdk_hd.flv",
                      },
                    },
                  },
                }),
              },
            },
          },
        },
      ],
    },
  };
  const fromSdk = parseStreams(sdkOnlyPayload);
  assert.equal(fromSdk.flv.FULL_HD1, "https://pull.example/sdk_origin.flv");
  assert.equal(fromSdk.flv.SD2, "https://pull.example/sdk_hd.flv");
  assert.equal(fromSdk.hls.FULL_HD1, "https://pull.example/sdk_origin.m3u8");
});

test("stream.js: 移除死导出 extractStreamsFromRoomEnter 并暴露共享单遍作用域解析引擎", () => {
  assert.equal("extractStreamsFromRoomEnter" in streamMod, false);
  assert.equal(typeof collectRoomContextIds, "function");
  assert.equal(typeof resolveScopedPaceFStream, "function");

  const ids = collectRoomContextIds({
    roomInfo: { web_rid: "778899", room: { id_str: "990011" } },
  });
  assert.equal(ids.explicitWebRids.has("778899"), true);
  assert.equal(ids.allIds.has("990011"), true);

  let extractCalls = 0;
  const res = resolveScopedPaceFStream(pace, null, (obj, source) => {
    extractCalls += 1;
    return { source, hasRoom: !!obj?.room };
  });
  assert.deepEqual(res, { source: "paceF", hasRoom: true });
  assert.equal(extractCalls, 1);
});
