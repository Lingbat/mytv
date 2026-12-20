import {it,expect} from 'vitest';
// @ts-expect-error Player is a browser-native ES module outside the Worker TS build.
import {asWebVTT} from '../../public/assets/player.js';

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
