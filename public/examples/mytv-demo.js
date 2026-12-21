export const meta = {
  id: "mytv.sample",
  name: "MyTV 播放测试",
  version: "1.0.0",
  protocol: 1,
  mature: false,
  kind: "source",
};

export default function () {
  return {
    search: {
      async search({ query }) {
        const sample = { id: "test-1", title: "MyTV 测试画面", type: "movie" };
        return { items: sample.title.toLowerCase().includes(query.toLowerCase()) ? [sample] : [], next: null };
      },
    },
    media: {
      async getDetail({ id }) {
        return {
          id, title: "MyTV 测试画面",
          playlists: [{ id: "main", label: "标准线路", episodes: [{ id: "ep1", index: 1, title: "四秒测试片段" }] }],
        };
      },
      async resolvePlayback() {
        return { streams: [{ url: "https://mytv-beta.pages.dev/examples/demo.m3u8", format: "hls", label: "320 × 180" }] };
      },
    },
  };
}
