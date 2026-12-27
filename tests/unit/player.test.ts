import {it,expect} from 'vitest';
// @ts-expect-error Player is a browser-native ES module outside the Worker TS build.
import {consumeSleepPause,asWebVTT,shiftWebVTT,clampSubtitleOffset,mediaSessionInfo,SUBTITLE_OFFSET_KEY} from '../../public/assets/player.js';

it('local SRT captions keep UTF-8 and multiline cues while converting timestamps',()=>{
  const srt='\uFEFF1\r\n00:02:03,401 --> 00:02:04,991\r\n第一行\r\n第二行\r\n\r\n2\r\n00:02:05,108 --> 00:02:07,020\r\n结尾';
  expect(asWebVTT(srt)).toBe('WEBVTT\n\n00:02:03.401 --> 00:02:04.991\n第一行\n第二行\n\n00:02:05.108 --> 00:02:07.020\n结尾\n');
});

it('local WebVTT captions exclude style blocks and reject files with no timed cues',()=>{
  expect(asWebVTT('WEBVTT\n\nSTYLE\n::cue {color:red}\n\n00:03.101 --> 00:05.021 align:start\n测试'))
    .toBe('WEBVTT\n\n00:03.101 --> 00:05.021\n测试\n');
  expect(()=>asWebVTT('WEBVTT\n\n00:99.111 --> 00:99.123\nBad')).toThrow();
  expect(()=>asWebVTT('无字幕时间轴')).toThrow();
});

it('local captions shifted by a positive offset move later and keep text and settings',()=>{
  const vtt='WEBVTT\n\ncue-1\n00:00:01.000 --> 00:00:02.000 align:start line:90%\n第一行\n第二行\n\n00:00:03.101 --> 00:00:04.021\n结尾\n';
  expect(shiftWebVTT(vtt,0.25)).toBe(
    'WEBVTT\n\ncue-1\n00:00:01.250 --> 00:00:02.250 align:start line:90%\n第一行\n第二行\n\n00:00:03.351 --> 00:00:04.271\n结尾\n');
});

it('local captions shifted earlier clamp at zero and drop cues entirely before zero',()=>{
  const vtt='WEBVTT\n\n00:00:00.200 --> 00:00:00.600\nA\n\n00:00:01.000 --> 00:00:02.500\nB\n\n00:00:03.000 --> 00:00:04.000\nC\n';
  expect(shiftWebVTT(vtt,-1.2)).toBe(
    'WEBVTT\n\n00:00:00.000 --> 00:00:01.300\nB\n\n00:00:01.800 --> 00:00:02.800\nC\n');
  expect(shiftWebVTT('WEBVTT\n\n00:00:00.500 --> 00:00:01.000\n早',-5)).toBe('WEBVTT\n\n');
});

it('local captions can cross an hour boundary and leave non-cue blocks alone',()=>{
  const vtt='WEBVTT\n\nNOTE keep me\n\nSTYLE\n::cue { color: red }\n\nintro\n00:59:59.500 --> 01:00:00.000\n跨小时\n';
  expect(shiftWebVTT(vtt,2)).toBe(
    'WEBVTT\n\nNOTE keep me\n\nSTYLE\n::cue { color: red }\n\nintro\n01:00:01.500 --> 01:00:02.000\n跨小时\n');
});

it('shifting local captions after asWebVTT works and zero/invalid offsets are no-ops',()=>{
  const vtt=asWebVTT('1\r\n00:02:03,401 --> 00:02:04,991\r\n第一行\r\n第二行\r\n\r\n2\r\n00:02:05,108 --> 00:02:07,020\r\n结尾');
  expect(shiftWebVTT(vtt,1.5)).toBe(
    'WEBVTT\n\n00:02:04.901 --> 00:02:06.491\n第一行\n第二行\n\n00:02:06.608 --> 00:02:08.520\n结尾\n');
  expect(shiftWebVTT(vtt,0)).toBe(vtt);
  expect(shiftWebVTT(vtt,Number.NaN)).toBe(vtt);
});

it('subtitle offset preference is clamped to a safe range and rounded to milliseconds',()=>{
  expect(clampSubtitleOffset(0.5)).toBe(0.5);
  expect(clampSubtitleOffset(-0.1-0.4)).toBe(-0.5);
  expect(clampSubtitleOffset(0.1+0.2)).toBe(0.3);
  expect(clampSubtitleOffset(999)).toBe(30);
  expect(clampSubtitleOffset(-999)).toBe(-30);
  expect(clampSubtitleOffset('nope')).toBe(0);
  expect(SUBTITLE_OFFSET_KEY).toBe('mytv.player.subtitleOffsetSeconds');
});

it('media session metadata prefers the live channel or VOD title, episode and artwork',()=>{
  expect(mediaSessionInfo({live:true,title:' CCTV-1 \n 综合 ',pageTitle:'直播 · MyTV'}))
    .toEqual({title:'CCTV-1 综合',artist:'MyTV 直播'});
  expect(mediaSessionInfo({live:false,title:'庆余年',episode:'第 1 集',pageTitle:'点播 · MyTV',
    artwork:'/poster.jpg',href:'https://mytv.test/vod'}))
    .toEqual({title:'庆余年 · 第 1 集',artist:'MyTV 点播',album:'庆余年',
      artwork:[{src:'https://mytv.test/poster.jpg'}]});
  expect(mediaSessionInfo({live:false,pageTitle:'三体 · MyTV'}))
    .toEqual({title:'三体',artist:'MyTV 点播'});
  expect(mediaSessionInfo({live:false,title:'第1集',episode:'第1集'}))
    .toEqual({title:'第1集',artist:'MyTV 点播'});
  expect(mediaSessionInfo({live:true})).toEqual({title:'MyTV 直播',artist:'MyTV 直播'});
});

it('media session artwork rejects non-http URLs instead of handing them to MediaMetadata',()=>{
  expect(mediaSessionInfo({live:false,title:'片',artwork:'javascript:alert(1)'}))
    .toEqual({title:'片',artist:'MyTV 点播'});
  expect(mediaSessionInfo({live:false,title:'片',artwork:'data:image/png;base64,AA=='}))
    .toEqual({title:'片',artist:'MyTV 点播'});
  expect(mediaSessionInfo({live:false,title:'片',artwork:'/relative.jpg'}))
    .toEqual({title:'片',artist:'MyTV 点播'});
});

it('a sleep deadline crossed during a provider switch holds autoplay until manual resume',()=>{
  const state={deadline:2000,value:'10',sleepPaused:false};
  expect(consumeSleepPause(state,1999)).toBe(false);
  expect(state.deadline).toBe(2000);
  expect(consumeSleepPause(state,2000)).toBe(true);
  expect(state.deadline).toBe(0);
  expect(state.value).toBe('0');
  expect(consumeSleepPause(state,2001)).toBe(true);
  state.sleepPaused=false;
  expect(consumeSleepPause(state,2002)).toBe(false);
});

it('expiry before manifest readiness survives timer cleanup until autoplay',()=>{
  const state={deadline:0,pausePending:true};
  expect(consumeSleepPause(state)).toBe(true);
  expect(state.pausePending).toBe(false);
  expect(consumeSleepPause(state)).toBe(true);
  expect(consumeSleepPause({end:true})).toBe(false);
});
