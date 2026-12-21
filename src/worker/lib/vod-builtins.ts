// Subgenre entries are ordered by the UI labels: movie 动作/喜剧/剧情/科幻/爱情/悬疑,
// tv 国产/港剧/韩剧/欧美/台剧/日剧, variety 大陆/港台/日韩/欧美,
// anime 国产/日本/欧美/动画电影, doc 纪录片. 0 means that label is unavailable
// (the API treats t=0 as all categories, as the legacy bd/hn entries already did).
// Any IDs after those label positions are extra provider categories not exposed
// by the current subgenre buttons.
export const providers = {
  iq: { base:"https://iqiyizyapi.com/api.php/provide/vod/", label:"爱奇资源", media:"ly166.com", genres:[[10,11,15,13,12,21],[26,27,28,29,30,31],[34,35,36,37],[1,2,3,5],[24]] },
  ik: { base:"https://ikunzyapi.com/api.php/provide/vod/", label:"iKun", media:"bfikuncdn.com", genres:[[6,7,11,9,8,17],[23,24,25,26,27,28],[31,32,33,34],[35,37,36,22],[20]] },
  md: { base:"https://www.moduzy.com/api.php/provide/vod/", label:"魔都资源", media:"modujx17.com", genres:[[10,11,15,13,12,21],[26,27,28,29,30,31],[34,35,36,37],[1,2,3,5],[24]] },
  bd: { base:"https://api.apibdzy.com/api.php/provide/vod/", label:"百度资源", media:"bdzybf22.com", genres:[[6,7,11,9,8,0],[13,17,15,14,18,16],[25,27,26,28],[29,30,31,39],[20]] },
  hn: { base:"https://www.hongniuzy2.com/api.php/provide/vod/", label:"红牛资源", media:"bfvvs.com", genres:[[5,6,10,8,7,0],[12,13,18,15,16,14],[39,41,40,42],[36,37,38,20],[19]] },
  lz: { base:"https://lzzyapi.com/api.php/provide/vod/", label:"量子资源", media:"", genres:[[6,7,11,9,8,0,10,12],[13,14,15,16,21,22,23,24],[25,26,27,28],[29,30,31,49,32,33,52],[20]] },
};
export type Source = keyof typeof providers;
export const sources:Source[] = ["iq","md","bd","hn","ik","lz"];
