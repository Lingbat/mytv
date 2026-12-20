// Append-only HLS fallbacks for the bundled catalog. No change to persisted
// channel IDs, original line indexes or user-managed source versions.
// Inputs: iptv-org/iptv, Guovin/TV, vbskycn/iptv and verified HTTPS variants.
const backups = new Map<string, string[]>([
  ["CCTV-12 社会与法", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-12-HQ/G_CCTV-12-HQ.m3u8"]],
  ["CCTV-13 新闻", ["https://ali-m-l.cztv.com/channels/lantian/channel21/1080p.m3u8"]],
  ["CCTV-3 综艺", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-3-HQ/G_CCTV-3-HQ.m3u8"]],
  ["CCTV-5 体育", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-5-HQ/G_CCTV-5-HQ.m3u8"]],
  ["CCTV-9 纪录", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-9-HQ/G_CCTV-9-HQ.m3u8"]],
  ["CGTN", ["https://0472.org/hls/cgtn.m3u8", "https://amg00405-rakutentv-cgtn-rakuten-i9tar.amagi.tv/master.m3u8", "https://cdn-6.nxplay.com.br/CGTN/index.m3u8", "https://hlspackager.akamaized.net/live/DB/CGTN_ENGLISH/HLS/CGTN_ENGLISH.m3u8"]],
  ["CGTN Documentary", ["https://hlspackager.akamaized.net/live/DB/CGTN_DOCUMENTARY/HLS/CGTN_DOCUMENTARY.m3u8"]],
  ["CGTN西语", ["https://cdnbarinas.tvzamora.com/cgtn/index.m3u8"]],
  ["CNA", ["https://d2e1asnsl7br7b.cloudfront.net/7782e205e72f43aeb4a48ec97f66ebbe/index.m3u8", "https://mumt05.tangotv.in/87NeALx2CNA/index.m3u8"]],
  ["上虞文化影院", ["https://l.cztvcloud.com/channels/lantian/SXshangyu2/720p.m3u8"]],
  ["上虞新商都", ["https://l.cztvcloud.com/channels/lantian/SXshangyu3/720p.m3u8"]],
  ["之江纪录", ["https://ali-m-l.cztv.com/channels/lantian/channel012/1080p.m3u8"]],
  ["云南卫视", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_YUNNAN-HQ/G_YUNNAN-HQ.m3u8"]],
  ["井研综合", ["https://tvfile.jyrmt.cn/nmip-media/channellive/channel104452/playlist.m3u8"]],
  ["人间卫视", ["https://5ddce30eb4b55.streamlock.net/bltvhd/bltv1/playlist.m3u8"]],
  ["余杭未来E", ["https://l.cztvcloud.com/channels/lantian/SXyuhang3/720p.m3u8"]],
  ["兰溪新闻综合", ["https://l.cztvcloud.com/channels/lantian/SXlanxi1/720p.m3u8"]],
  ["南京教科", ["https://nklive.nbs.cn/hls/75b3c462-b831-4de7-a34b-5d3221db2069/index.m3u8"]],
  ["唯心电视", ["https://mobile.ccdntech.com/transcoder/_definst_/vod164_Live/live/playlist.m3u8"]],
  ["广州综合", ["https://tencentplaybusiness.gztv.com/live/zonghes.m3u8"]],
  ["开化国家公园", ["https://l.cztvcloud.com/channels/lantian/SXkaihua2/720p.m3u8"]],
  ["文成新闻综合", ["https://l.cztvcloud.com/channels/lantian/SXwencheng1/720p.m3u8"]],
  ["新昌生活", ["https://l.cztvcloud.com/channels/lantian/SXxinchang2/720p.m3u8"]],
  ["普陀电视台", ["https://l.cztvcloud.com/channels/lantian/SXputuo1/720p.m3u8"]],
  ["武义新闻综合", ["https://l.cztvcloud.com/channels/lantian/SXwuyi1/720p.m3u8"]],
  ["武进生活", ["https://live.wjyanghu.com/live/CH2.m3u8"]],
  ["河北卫视", ["https://restream.pdtvhd.com/memfs/1db8c005-9365-4b32-94a4-3736987b5646.m3u8"]],
  ["浙江公共新闻", ["https://ali-m-l.cztv.com/channels/lantian/channel007/1080p.m3u8", "https://ali-m-l.cztv.com/channels/lantian/channel07/1080p.m3u8"]],
  ["浙江卫视", ["https://ali-m-l.cztv.com/channels/lantian/channel001/1080p.m3u8"]],
  ["浙江新闻", ["https://ali-m-l.cztv.com/channels/lantian/channel007/720p.m3u8"]],
  ["浙江民生", ["https://ali-m-l.cztv.com/channels/lantian/channel006/1080p.m3u8"]],
  ["浙江经济", ["https://ali-m-l.cztv.com/channels/lantian/channel03/720p.m3u8"]],
  ["浙江经视", ["https://ali-m-l.cztv.com/channels/lantian/channel003/720p.m3u8"]],
  ["浙江遂昌", ["https://l.cztvcloud.com/channels/lantian/SXsuichang1/720p.m3u8"]],
  ["浙江钱江都市", ["https://ali-m-l.cztv.com/channels/lantian/channel002/1080p.m3u8"]],
  ["浙江钱江频道", ["https://ali-m-l.cztv.com/channels/lantian/channel02/1080p.m3u8"]],
  ["缙云新闻综合", ["https://l.cztvcloud.com/channels/lantian/SXjinyun1/720p.m3u8"]],
  ["荆门新闻综合", ["https://stream.jmtv.com.cn/xwzh/sd/live.m3u8"]],
  ["象山新闻综合", ["https://l.cztvcloud.com/channels/lantian/SXxiangshan1/720p.m3u8"]],
  ["金鹰卡通", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_JINYING/G_JINYING.m3u8"]],
  ["青川综合", ["https://qcfile.qcrmt.com/nmip-media/channellive/channel100933/playlist.m3u8"]],
  ["青田电视台", ["https://l.cztvcloud.com/channels/lantian/SXqingtian1/720p.m3u8"]],
  ["黑龙江卫视", ["https://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HEILONGJIANG-HQ/G_HEILONGJIANG-HQ.m3u8"]],
  ["龙泉新闻综合", ["https://l.cztvcloud.com/channels/lantian/SXlongquan1/720p.m3u8"]],
]);

export function extraLiveLines(versionId: string, name: string) {
  if (versionId !== "ver_default_v1") return [];
  return (backups.get(name) ?? []).map(url => ({ url, headers: {}, kind: "hls" as const }));
}
