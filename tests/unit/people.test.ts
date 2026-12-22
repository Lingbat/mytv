import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error people.js is a browser-native ES module outside the Worker TS build.
import * as people from '../../public/assets/people.js';

const PEOPLE_PATH = resolve(process.cwd(), 'public/assets/people.js');
const PEOPLE_CSS_PATH = resolve(process.cwd(), 'public/assets/people.css');
const VOD_PATH = resolve(process.cwd(), 'public/assets/vod.js');
const INDEX_PATH = resolve(process.cwd(), 'public/index.html');
const SW_PATH = resolve(process.cwd(), 'public/sw.js');

const source = readFileSync(PEOPLE_PATH, 'utf8');
const css = readFileSync(PEOPLE_CSS_PATH, 'utf8');
const vodSource = readFileSync(VOD_PATH, 'utf8');
const indexHtml = readFileSync(INDEX_PATH, 'utf8');
const swSource = readFileSync(SW_PATH, 'utf8');

/* ========================================================================== *
 * Pure helpers (safe to run in Node without a DOM)
 * ========================================================================== */

describe('people helpers · query contract', () => {
  it('cleans actor names like the Worker query parser and never silently truncates', () => {
    expect(people.cleanActorQuery('  刘 \u200b 德\n华  ')).toBe('刘 德华');
    expect(people.cleanActorQuery('  刘  德  华  ')).toBe('刘 德 华');
    expect(people.cleanActorQuery('\u0000\t  Andy   Lau  ')).toBe('Andy Lau');
    expect(people.cleanActorQuery(123)).toBe('');
    expect(people.cleanActorQuery(null)).toBe('');

    expect(people.validateActorQuery('   ')).toEqual({ ok: false, value: '', message: '请输入演员姓名。' });
    const fifty = '演'.repeat(50);
    expect(people.validateActorQuery(' ' + fifty + ' ')).toEqual({ ok: true, value: fifty, message: '' });
    const tooLong = people.validateActorQuery('演'.repeat(51));
    expect(tooLong.ok).toBe(false);
    expect(tooLong.value).toHaveLength(51);
    expect(tooLong.message).toContain('50');
  });

  it('builds encoded /api/vod/people requests only', () => {
    expect(people.peopleSearchPath(' 刘德华 ')).toBe('/api/vod/people?q=' + encodeURIComponent('刘德华'));
    expect(people.peopleSearchPath('a&b=c')).toBe('/api/vod/people?q=a%26b%3Dc');
    expect(people.personDetailPath('123')).toBe('/api/vod/people?id=123');
    expect(people.personDetailPath(123)).toBe('/api/vod/people?id=123');
    for (const bad of ['', '12x', '0', '-1', '1.5', '99999999999', null, undefined, true]) {
      expect(people.personDetailPath(bad), String(bad)).toBe('');
    }
  });
});

describe('people helpers · TMDB artwork proxy', () => {
  it('rewrites strict official TMDB paths to the same-origin image proxy', () => {
    expect(people.tmdbArtworkUrl('https://image.tmdb.org/t/p/w185/AbC_de-1.jpg'))
      .toBe('/api/vod/image?size=w185&file=AbC_de-1.jpg');
    expect(people.tmdbArtworkUrl('https://image.tmdb.org/t/p/w500/andy.lau.webp'))
      .toBe('/api/vod/image?size=w500&file=andy.lau.webp');
    expect(people.tmdbArtworkUrl('https://image.tmdb.org/t/p/w1280/pic.PNG'))
      .toBe('/api/vod/image?size=w1280&file=pic.PNG');
  });

  it('rejects external hosts, non-TMDB sizes, traversal and query tricks', () => {
    const invalid = [
      'http://image.tmdb.org/t/p/w185/a.jpg',
      'https://evil.example/t/p/w185/a.jpg',
      'https://image.tmdb.org.evil.example/t/p/w185/a.jpg',
      'https://image.tmdb.org/t/p/original/a.jpg',
      'https://image.tmdb.org/t/p/w999/a.jpg',
      'https://image.tmdb.org/t/p/w185/../a.jpg',
      'https://image.tmdb.org/t/p/w185/sub/a.jpg',
      'https://image.tmdb.org/t/p/w185/a.svg',
      'https://image.tmdb.org/t/p/w185/a.jpg?x=1',
      'https://image.tmdb.org/t/p/w185/a.jpg#x',
      'https://image.tmdb.org/t/p/w185/a.jpg\n',
      '//image.tmdb.org/t/p/w185/a.jpg',
      '/t/p/w185/a.jpg',
      '', null, undefined, 42, {},
    ];
    for (const value of invalid) expect(people.tmdbArtworkUrl(value), String(value)).toBe('');
  });

  it('keeps the exact same strict artwork path source as vod.js (no circular import)', () => {
    expect(vodSource).toContain(people.TMDB_ARTWORK_PATTERN);
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\bfrom\s+['"]/);
    expect(source).not.toContain('./vod.js');
  });
});

describe('people helpers · untrusted response normalisation', () => {
  it('normalises search candidates and drops malformed/duplicate entries', () => {
    const result = people.normalizePeopleSearch({
      enabled: true,
      people: [
        {
          tmdbId: 7, name: ' 刘德华 ', originalName: 'Andy Lau',
          profile: 'https://image.tmdb.org/t/p/w185/andy.jpg',
          knownForDepartment: 'Acting', popularity: 12.34567, secret: '<b>raw</b>',
          knownFor: [
            { title: ' 无间道 ', year: '2002', mediaType: 'movie' },
            { title: '', year: '2002', mediaType: 'movie' },
            { title: '坏类型', year: '2002', mediaType: 'book' },
            null,
          ],
        },
        { tmdbId: 7, name: '重复', profile: 'https://image.tmdb.org/t/p/w185/x.jpg' },
        { tmdbId: 0, name: '无效编号' },
        { tmdbId: 8, name: '', originalName: 'Only Original', profile: 'https://evil.example/p.jpg' },
        { tmdbId: 9, name: '坏头像', profile: 'https://image.tmdb.org/t/p/original/p.jpg', knownFor: 'not-an-array' },
      ],
    });
    expect(result.enabled).toBe(true);
    expect(result.matched).toBe(true);
    expect(result.people.map((p: any) => p.name)).toEqual(['刘德华', 'Only Original', '坏头像']);
    expect(result.people[0]).toMatchObject({
      tmdbId: 7, name: '刘德华', originalName: 'Andy Lau',
      profile: '/api/vod/image?size=w185&file=andy.jpg',
      knownForDepartment: 'Acting', popularity: 12.346,
    });
    expect(result.people[0].knownFor).toEqual([
      { title: '无间道', year: '2002', mediaType: 'movie' },
      { title: '坏类型', year: '2002', mediaType: '' },
    ]);
    expect(result.people[0]).not.toHaveProperty('secret');
    expect(result.people[1]).toMatchObject({ profile: '', originalName: 'Only Original' });
    expect(result.people[2]).toMatchObject({ profile: '', knownFor: [] });
  });

  it('caps candidates and treats every non-enabled shape as disabled', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ tmdbId: i + 1, name: '演员' + i }));
    expect(people.normalizePeopleSearch({ enabled: true, people: many }).people).toHaveLength(6);
    for (const payload of [null, undefined, {}, { enabled: false, people: many }, { enabled: 'true', people: many }]) {
      const result = people.normalizePeopleSearch(payload);
      expect(result.enabled, JSON.stringify(payload)).toBe(false);
      expect(result.people).toEqual([]);
      expect(result.matched).toBe(false);
    }
    expect(people.normalizePeopleSearch({ enabled: true, people: 'x' })).toEqual({ enabled: true, matched: false, people: [] });
  });

  it('normalises person details/credits and preserves the enabled/matched contract', () => {
    const result = people.normalizePersonDetail({
      enabled: true,
      matched: true,
      person: {
        tmdbId: 7, name: ' 刘德华 ', originalName: 'Andy Lau',
        profile: 'https://image.tmdb.org/t/p/w500/andy.jpg',
        biography: '  第一行\r\n第二行\u0000  ',
        birthday: '1961-09-27', placeOfBirth: ' 中国香港 ', knownForDepartment: 'Acting',
        credits: [
          {
            tmdbId: 100, mediaType: 'movie', title: '无间道', originalTitle: '無間道',
            year: '2002', releaseDate: '2002-12-12',
            poster: 'https://image.tmdb.org/t/p/w500/dao.jpg',
            rating: 8.34, voteCount: 123, character: ' 刘建明 ', popularity: 20, creditId: 'abc_1',
          },
          { tmdbId: 100, mediaType: 'movie', title: '重复', year: '2002' },
          { tmdbId: 101, mediaType: 'tv', title: '坏年份', year: '20x2' },
          { tmdbId: 102, mediaType: 'person', title: '坏类型', year: '2020' },
          {
            tmdbId: 103, mediaType: 'tv', title: '', originalTitle: '原名剧', year: '2020',
            poster: 'https://evil.example/x.jpg', releaseDate: 'not-a-date',
          },
        ],
      },
    });
    expect(result.enabled).toBe(true);
    expect(result.matched).toBe(true);
    const person = result.person;
    expect(person).toMatchObject({
      tmdbId: 7, name: '刘德华', originalName: 'Andy Lau',
      profile: '/api/vod/image?size=w500&file=andy.jpg',
      biography: '第一行\n第二行', birthday: '1961-09-27',
      placeOfBirth: '中国香港', knownForDepartment: 'Acting',
    });
    expect(person.credits).toHaveLength(2);
    expect(person.credits[0]).toMatchObject({
      tmdbId: 100, mediaType: 'movie', title: '无间道', originalTitle: '無間道',
      year: '2002', releaseDate: '2002-12-12',
      poster: '/api/vod/image?size=w500&file=dao.jpg',
      rating: 8.3, voteCount: 123, character: '刘建明', popularity: 20, creditId: 'abc_1',
    });
    expect(person.credits[1]).toMatchObject({
      tmdbId: 103, mediaType: 'tv', title: '原名剧', originalTitle: '原名剧',
      poster: '', rating: null, releaseDate: '',
    });
  });

  it('caps credits and rejects disabled, unmatched or malformed person responses', () => {
    const credits = Array.from({ length: 55 }, (_, i) => ({
      tmdbId: i + 1, mediaType: i % 2 ? 'tv' : 'movie', title: '作品' + i, year: '2020',
    }));
    const capped = people.normalizePersonDetail({
      enabled: true, matched: true,
      person: { tmdbId: 1, name: '演员', credits },
    });
    expect(capped.person.credits).toHaveLength(40);

    expect(people.normalizePersonDetail({ enabled: false, matched: true, person: { tmdbId: 1, name: 'x' } }))
      .toEqual({ enabled: false, matched: false, person: null });
    expect(people.normalizePersonDetail({ enabled: true, matched: false }))
      .toEqual({ enabled: true, matched: false, person: null });
    expect(people.normalizePersonDetail({ enabled: true, matched: true, person: null }))
      .toEqual({ enabled: true, matched: false, person: null });
    expect(people.normalizePersonDetail({ enabled: true, matched: true, person: { tmdbId: 'x', name: '无人' } }))
      .toEqual({ enabled: true, matched: false, person: null });
    expect(people.normalizePersonDetail(null)).toEqual({ enabled: false, matched: false, person: null });

    const odd = people.normalizePersonDetail({
      enabled: true, matched: true,
      person: { tmdbId: 2, originalName: 'Original Only', biography: 42, birthday: '1961/09/27', credits: [] },
    }).person;
    expect(odd.name).toBe('Original Only');
    expect(odd.biography).toBe('');
    expect(odd.birthday).toBe('');
  });
});

describe('people helpers · display labels', () => {
  it('maps departments, media types and credit subtitles', () => {
    expect(people.departmentLabel('Acting')).toBe('演员');
    expect(people.departmentLabel('directing')).toBe('导演');
    expect(people.departmentLabel('Custom Dept')).toBe('Custom Dept');
    expect(people.departmentLabel(null)).toBe('');
    expect(people.mediaTypeLabel('movie')).toBe('电影');
    expect(people.mediaTypeLabel('tv')).toBe('剧集');
    expect(people.mediaTypeLabel('person')).toBe('');
    expect(people.creditSubtitle({ mediaType: 'movie', year: '1994', character: '安迪' })).toBe('电影 · 1994 · 饰 安迪');
    expect(people.creditSubtitle({ mediaType: 'tv', year: '2020' })).toBe('剧集 · 2020');
    expect(people.creditSubtitle(null)).toBe('');
  });

  it('formats known-for, facts and user-facing errors safely', () => {
    expect(people.knownForText({ knownFor: [{ title: '无间道', year: '2002' }, { title: '天下无贼', year: '' }] }))
      .toBe('无间道（2002） · 天下无贼');
    expect(people.knownForText(null)).toBe('');
    expect(people.knownForText({ knownFor: 'x' })).toBe('');
    expect(people.personFacts({ birthday: '1961-09-27', placeOfBirth: '中国香港', knownForDepartment: 'Acting' }))
      .toEqual([{ label: '生日', value: '1961-09-27' }, { label: '出生地', value: '中国香港' }, { label: '领域', value: '演员' }]);
    expect(people.personFacts({ birthday: '1961/09/27', placeOfBirth: '', knownForDepartment: '' })).toEqual([]);
    expect(people.peopleErrorMessage({ status: 401, message: 'expired' })).toContain('登录');
    expect(people.peopleErrorMessage({ status: 502, message: 'TMDB 资料暂时不可用，请稍后重试' })).toBe('TMDB 资料暂时不可用，请稍后重试');
    expect(people.peopleErrorMessage(null)).toBe('请求失败，请检查网络后重试。');
  });
});

/* ========================================================================== *
 * Static safety / integration contract
 * ========================================================================== */

describe('people module · static safety contract', () => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('has no dependency, HTML sink, direct fetch, eval or hard-coded external link', () => {
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\bfrom\s+['"]/);
    expect(code).not.toMatch(/\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|(?:^|[^.\w])eval\s*\(|new\s+Function/);
    expect(code).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/window\.open|location\.href\s*=/);
    expect(code).toContain('textContent');
    expect(code).toContain('createPeopleView');
  });

  it('uses the existing api convention with redirectOn401:false on both non-critical reads', () => {
    expect(code).not.toContain('redirectOn401: true');
    expect(code.match(/redirectOn401:\s*false/g)?.length).toBeGreaterThanOrEqual(2);
    expect(code).toContain('peopleSearchPath(query)');
    expect(code).toContain('personDetailPath(id)');
    expect(code).not.toMatch(/['"]`?\/api\/play|['"]`?\/p\//);
  });

  it('exports the controller and reusable helpers without touching window on import', () => {
    for (const name of [
      'createPeopleView', 'mountPeople', 'mountPeopleView',
      'tmdbArtworkUrl', 'normalizePeopleSearch', 'normalizePersonDetail',
      'enhanceTmdbCast', 'peopleSearchPath', 'personDetailPath',
      'cleanActorQuery', 'validateActorQuery', 'departmentLabel',
      'creditSubtitle', 'knownForText', 'personFacts', 'peopleErrorMessage',
    ]) {
      expect(typeof people[name], name).toBe('function');
    }
    expect(source).toContain("'mytv:remote'");
    expect(source).toContain('Escape');
  });

  it('ships responsive scoped CSS for entry, candidates, detail, credits and cast buttons', () => {
    expect(css).toContain('.vpeople-entry');
    expect(css).toContain('.vpeople-people');
    expect(css).toContain('.vpersonhero');
    expect(css).toContain('.vcredits');
    expect(css).toContain('.vtmdbcast .vcastbutton');
    expect(css).toMatch(/@media\s*\(max-width:690px\)/);
    expect(css).toContain('prefers-reduced-motion');
    expect((css.match(/\{/g) || []).length).toBe((css.match(/\}/g) || []).length);
    expect(css).not.toMatch(/@import|url\s*\(\s*['"]?https?:/i);
  });
});

/* ========================================================================== *
 * Stage two: the real vod.js / shell wiring
 * ========================================================================== */

describe('vod.js · actor search wiring', () => {
  it('imports createPeopleView and constructs the controller after the VOD skeleton is mounted', () => {
    expect(vodSource).toContain("import {createPeopleView} from './people.js';");
    const appendAt = vodSource.indexOf("root.append(box('vhead',h('h1',{},'点播'),form),recent,picker.element,nav,privacyHost,body);");
    const createAt = vodSource.indexOf('const peopleView=createPeopleView({');
    const paintAt = vodSource.indexOf('function paintTmdb(');
    expect(appendAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(appendAt);
    expect(createAt).toBeLessThan(paintAt);
    const createBlock = vodSource.slice(createAt, vodSource.indexOf('});', createAt) + 3);
    expect(createBlock).toContain('root,');
    expect(createBlock).toContain('api,');
    expect(createBlock).toContain('getSearchInput:()=>search');
    expect(createBlock).toContain("goSearch:()=>go('搜索')");
    expect(createBlock).toContain('onOpen:()=>{recent.hidden=true;picker.element.hidden=true;search.blur()}');
    expect(createBlock).toContain('onClose:()=>{picker.element.hidden=false}');
  });

  it('enhances the TMDB cast with the non-shadowed controller and still tears everything down', () => {
    // paintTmdb has its own local `const people` (directors/writers). The
    // controller must use another name or enhanceCast would be called on a div.
    expect(vodSource).toContain('tmdb.replaceChildren(...nodes);tmdb.hidden=false;\n    peopleView.enhanceCast(tmdb);');
    expect(vodSource).not.toMatch(/\bpeople\.enhanceCast\s*\(/);

    const cleanupAt = vodSource.lastIndexOf("return ()=>{window.removeEventListener('mytv:remote',remote)");
    expect(cleanupAt).toBeGreaterThan(-1);
    const cleanup = vodSource.slice(cleanupAt, vodSource.indexOf('\n}', cleanupAt));
    expect(cleanup).toContain('peopleView.destroy()');
    expect(cleanup).toContain('stop()');
    expect(cleanup).toContain('void sync.flush()');
  });

  it('keeps every prefetch/source-memory hook while adding the people controller', () => {
    expect(vodSource).toContain("from './prefetch.js'");
    expect(vodSource).toContain("from './source-memory.js'");
    expect(vodSource).toContain('const peopleView=createPeopleView({');
    expect(vodSource).toContain('peopleView.destroy()');
    expect(vodSource.match(/peopleView\.enhanceCast\(tmdb\)/g)).toHaveLength(1);
  });

  it('loads people.css after vod.css and precaches both people assets', () => {
    expect(indexHtml).toContain('<link rel="stylesheet" href="/assets/people.css">');
    expect(indexHtml.indexOf('/assets/people.css')).toBeGreaterThan(indexHtml.indexOf('/assets/vod.css'));
    expect(swSource).toContain("'/assets/people.css'");
    expect(swSource).toContain("'/assets/people.js'");
  });
});

/* ========================================================================== *
 * Lightweight fake DOM for the controller (no jsdom/happy-dom dependency)
 * ========================================================================== */

type Listener = (event: any) => void;

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument;
  data: string;
  constructor(doc: FakeDocument, data: string) { this.ownerDocument = doc; this.data = data; }
  get textContent(): string { return this.data; }
  set textContent(value: string) { this.data = String(value); }
  remove(): void {
    const parent = this.parentNode;
    if (!parent) return;
    const i = parent.childNodes.indexOf(this);
    if (i >= 0) parent.childNodes.splice(i, 1);
    this.parentNode = null;
  }
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  childNodes: Array<FakeElement | FakeText> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  value = '';
  paused = false;
  title = '';
  id = '';
  private classNameValue = '';
  listeners = new Map<string, Listener[]>();

  constructor(doc: FakeDocument, tag: string) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toLowerCase();
  }

  get className(): string { return this.classNameValue; }
  set className(value: string) {
    this.classNameValue = String(value);
    this.attributes.set('class', this.classNameValue);
  }

  get classList() {
    const self = this;
    const tokens = () => new Set(self.className.split(/\s+/).filter(Boolean));
    const write = (set: Set<string>) => { self.className = [...set].join(' '); };
    return {
      add: (...names: string[]) => { const set = tokens(); names.forEach(n => set.add(n)); write(set); },
      remove: (...names: string[]) => { const set = tokens(); names.forEach(n => set.delete(n)); write(set); },
      contains: (name: string) => tokens().has(name),
      toggle: (name: string) => { const set = tokens(); if (set.has(name)) { set.delete(name); write(set); return false; } set.add(name); write(set); return true; },
    };
  }

  get children(): FakeElement[] { return this.childNodes.filter((n): n is FakeElement => n.nodeType === 1); }
  get firstChild(): FakeElement | FakeText | null { return this.childNodes[0] ?? null; }
  get isConnected(): boolean {
    let node: FakeElement | null = this;
    while (node) { if (node === this.ownerDocument.body) return true; node = node.parentNode; }
    return false;
  }

  get textContent(): string { return this.childNodes.map(n => n.textContent).join(''); }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (String(value)) this.append(String(value));
  }

  append(...nodes: any[]): void {
    for (const raw of nodes) {
      const node: FakeElement | FakeText = raw instanceof FakeElement || raw instanceof FakeText
        ? raw : new FakeText(this.ownerDocument, String(raw));
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  replaceChildren(...nodes: any[]): void {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  remove(): void {
    const parent = this.parentNode;
    if (!parent) return;
    const i = parent.childNodes.indexOf(this);
    if (i >= 0) parent.childNodes.splice(i, 1);
    this.parentNode = null;
  }

  after(node: FakeElement): void {
    const parent = this.parentNode;
    if (!parent) return;
    if (node.parentNode) node.remove();
    const i = parent.childNodes.indexOf(this);
    node.parentNode = parent;
    parent.childNodes.splice(i + 1, 0, node);
  }

  contains(node: FakeElement): boolean {
    let current: FakeElement | null = node;
    while (current) { if (current === this) return true; current = current.parentNode; }
    return false;
  }

  setAttribute(name: string, value: unknown): void {
    const text = String(value);
    this.attributes.set(name, text);
    if (name === 'class') this.classNameValue = text;
    else if (name === 'id') this.id = text;
    else if (name === 'title') this.title = text;
    else if (name === 'hidden') this.hidden = true;
    else if (name === 'disabled') this.disabled = true;
    else if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_all, ch) => ch.toUpperCase());
      this.dataset[key] = text;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }

  focus(): void { this.ownerDocument.activeElement = this; }
  blur(): void { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  scrollIntoView(): void {}

  matches(selector: string): boolean {
    let rest = selector.trim();
    if (!rest) return false;
    const tag = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tag) { if (this.tagName !== tag[0].toLowerCase()) return false; rest = rest.slice(tag[0].length); }
    for (const cls of rest.match(/\.[\w-]+/g) || []) {
      if (!this.className.split(/\s+/).includes(cls.slice(1))) return false;
    }
    for (const attr of rest.match(/\[[^\]]+\]/g) || []) {
      if (!this.attributes.has(attr.slice(1, -1).split('=')[0])) return false;
    }
    return true;
  }

  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) { if (node.matches(selector)) return node; node = node.parentNode; }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.trim().split(/\s+/);
    const out: FakeElement[] = [];
    const walk = (parent: FakeElement) => {
      for (const child of parent.children) {
        if (matchesChain(child, parts, parts.length - 1)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, fn: Listener, options?: any): void {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const key = type + ':' + (capture ? 'capture' : 'bubble');
    const list = this.listeners.get(key) || [];
    list.push(fn);
    this.listeners.set(key, list);
  }

  removeEventListener(type: string, fn: Listener, options?: any): void {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const key = type + ':' + (capture ? 'capture' : 'bubble');
    const list = this.listeners.get(key);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
}

function matchesChain(el: FakeElement, parts: string[], index: number): boolean {
  if (!el.matches(parts[index])) return false;
  if (index === 0) return true;
  for (let parent = el.parentNode; parent; parent = parent.parentNode) {
    if (matchesChain(parent, parts, index - 1)) return true;
  }
  return false;
}

class FakeWindow {
  document: FakeDocument | null = null;
  scrollY = 0;
  scrollCalls: Array<[number, number]> = [];
  listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  scrollTo(x: any, y?: number): void {
    const top = x && typeof x === 'object' ? Number(x.top) || 0 : Number(x) || 0;
    this.scrollY = top;
    this.scrollCalls.push([top, x && typeof x === 'object' ? 0 : Number(y) || 0]);
  }
  emit(type: string, event: any = {}): void {
    for (const fn of [...(this.listeners.get(type) || [])]) fn({ type, ...event });
  }
}

class FakeDocument {
  defaultView: FakeWindow;
  activeElement: any = null;
  body: FakeElement;
  listeners = new Map<string, Listener[]>();

  constructor() {
    this.defaultView = new FakeWindow();
    this.defaultView.document = this;
    this.body = new FakeElement(this, 'body');
    this.activeElement = this.body;
  }

  createElement(tag: string): FakeElement { return new FakeElement(this, tag); }
  createTextNode(text: string): FakeText { return new FakeText(this, text); }

  addEventListener(type: string, fn: Listener, options?: any): void {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const key = type + ':' + (capture ? 'capture' : 'bubble');
    const list = this.listeners.get(key) || [];
    list.push(fn);
    this.listeners.set(key, list);
  }

  removeEventListener(type: string, fn: Listener, options?: any): void {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const key = type + ':' + (capture ? 'capture' : 'bubble');
    const list = this.listeners.get(key);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }

  /** Simple capture+bubble event dispatch for the few events the controller uses. */
  fire(target: FakeElement, type: string, extra: Record<string, any> = {}): boolean {
    const event: any = {
      type, target, currentTarget: null, defaultPrevented: false, _stopped: false,
      preventDefault() { event.defaultPrevented = true; },
      stopPropagation() { event._stopped = true; },
      ...extra,
    };
    const path: FakeElement[] = [];
    for (let node: FakeElement | null = target; node; node = node.parentNode) path.push(node);
    for (const fn of [...(this.listeners.get(type + ':capture') || [])]) {
      event.currentTarget = this; fn(event);
      if (event._stopped) return !event.defaultPrevented;
    }
    for (const node of [...path].reverse()) {
      for (const fn of [...(node.listeners.get(type + ':capture') || [])]) {
        event.currentTarget = node; fn(event);
        if (event._stopped) return !event.defaultPrevented;
      }
    }
    for (const node of path) {
      for (const fn of [...(node.listeners.get(type + ':bubble') || [])]) {
        event.currentTarget = node; fn(event);
        if (event._stopped) return !event.defaultPrevented;
      }
    }
    for (const fn of [...(this.listeners.get(type + ':bubble') || [])]) {
      event.currentTarget = this; fn(event);
      if (event._stopped) return !event.defaultPrevented;
    }
    return !event.defaultPrevented;
  }
}

const SEARCH_PATH = '/api/vod/people?q=' + encodeURIComponent('刘德华');
const DETAIL_PATH = '/api/vod/people?id=1';

function searchPayload() {
  return {
    enabled: true,
    matched: true,
    people: [
      {
        tmdbId: 1, name: '刘德华', originalName: 'Andy Lau',
        profile: 'https://image.tmdb.org/t/p/w185/andy.jpg',
        knownForDepartment: 'Acting', popularity: 20,
        knownFor: [{ title: '无间道', year: '2002', mediaType: 'movie' }],
      },
      {
        tmdbId: 2, name: '刘德华替身', originalName: 'Stunt Double',
        profile: 'https://evil.example/x.jpg', knownForDepartment: 'Acting', knownFor: [],
      },
    ],
  };
}

function detailPayload() {
  return {
    enabled: true,
    matched: true,
    person: {
      tmdbId: 1, name: '刘德华', originalName: 'Andy Lau',
      profile: 'https://image.tmdb.org/t/p/w500/andy.jpg',
      biography: '中国香港男演员、歌手。', birthday: '1961-09-27',
      placeOfBirth: '中国香港', knownForDepartment: 'Acting',
      credits: [{
        tmdbId: 100, mediaType: 'movie', title: '无间道', originalTitle: '無間道',
        year: '2002', releaseDate: '2002-12-12',
        poster: 'https://image.tmdb.org/t/p/w500/dao.jpg',
        rating: 8.3, voteCount: 1200, character: '刘建明', popularity: 30, creditId: 'credit-1',
      }],
    },
  };
}

function setup(handler?: (path: string, init: any) => any) {
  const doc = new FakeDocument();
  (globalThis as any).document = doc;
  const win = doc.defaultView;
  const root = doc.createElement('main');
  root.className = 'cinema';
  root.id = 'main-content';
  doc.body.append(root);

  const head = doc.createElement('div');
  head.className = 'vhead';
  const title = doc.createElement('h1');
  title.textContent = '点播';
  const form = doc.createElement('form');
  form.className = 'vsearch';
  const searchInput = doc.createElement('input');
  searchInput.setAttribute('type', 'search');
  form.append(searchInput);
  head.append(title, form);

  const recent = doc.createElement('div');
  recent.className = 'vrecent';
  recent.hidden = true;
  const nav = doc.createElement('div');
  nav.className = 'vtabs';
  const vodBody = doc.createElement('div');
  vodBody.className = 'vbody';
  vodBody.append('旧的推荐内容');
  root.append(head, recent, nav, vodBody);

  const calls: Array<{ path: string; init: any }> = [];
  let currentHandler = handler || ((path: string) => path.includes('?id=') ? detailPayload() : searchPayload());
  const api = async (path: string, init?: any) => {
    calls.push({ path, init });
    return currentHandler(path, init);
  };
  const goCalls: string[] = [];
  const view = people.createPeopleView({
    root, api,
    getSearchInput: () => searchInput,
    goSearch: (searchTitle: string) => { goCalls.push(searchTitle); },
    onOpen: () => { recent.hidden = true; },
  });
  return {
    doc, win, root, head, nav, vodBody, recent, searchInput, view, calls, goCalls,
    setHandler(next: (path: string, init: any) => any) { currentHandler = next; },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

afterEach(() => { delete (globalThis as any).document; });

describe('createPeopleView · minimal vod.js wiring', () => {
  it('injects a visible entry and opens a panel that hides the VOD view without destroying it', () => {
    const { doc, root, head, nav, vodBody, recent, view, searchInput } = setup();
    const entry = head.querySelector('.vpeople-entry');
    expect(entry).not.toBeNull();
    expect(entry!.textContent).toBe('搜演员');
    expect(entry!.getAttribute('aria-controls')).toBe('vod-people-view');
    expect(entry!.getAttribute('aria-expanded')).toBe('false');
    expect(head.classList.contains('has-people')).toBe(true);
    expect(root.querySelector('.vpeople')!.hidden).toBe(true);

    doc.fire(entry!, 'click');
    expect(view.getState().open).toBe(true);
    expect(head.hidden).toBe(true);
    expect(nav.hidden).toBe(true);
    expect(vodBody.hidden).toBe(true);
    expect(recent.hidden).toBe(true);
    expect(root.querySelector('.vpeople')!.hidden).toBe(false);
    expect(entry!.getAttribute('aria-expanded')).toBe('true');
    expect(doc.activeElement).toBe(view.elements.input);
    expect(vodBody.textContent).toBe('旧的推荐内容');

    view.close();
    expect(view.getState().open).toBe(false);
    expect(head.hidden).toBe(false);
    expect(nav.hidden).toBe(false);
    expect(vodBody.hidden).toBe(false);
    expect(recent.hidden).toBe(true);
    expect(entry!.getAttribute('aria-expanded')).toBe('false');
    expect(vodBody.textContent).toBe('旧的推荐内容');
    expect(searchInput.value).toBe('');
  });

  it('searches with redirectOn401:false, renders candidates, then opens details and searches VOD by title', async () => {
    const { doc, head, vodBody, view, calls, goCalls, searchInput } = setup();
    const pending = view.search(' 刘德华 ');
    expect(view.getState().pending).toBe(true);
    expect(view.elements.status.textContent).toContain('正在搜索演员');
    expect(view.elements.input.value).toBe('刘德华');
    expect(await pending).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(SEARCH_PATH);
    expect(calls[0].init).toEqual({ redirectOn401: false });
    expect(view.getState()).toMatchObject({ mode: 'search', query: '刘德华', searched: true, pending: false });
    expect(view.elements.status.textContent).toContain('找到 2 位演员');
    const cards = view.elements.results.querySelectorAll('.vpersoncard');
    expect(cards).toHaveLength(2);
    expect(view.elements.results.textContent).toContain('刘德华');
    expect(view.elements.results.textContent).toContain('Andy Lau');
    expect(view.elements.results.textContent).toContain('代表作：无间道（2002）');
    expect(cards[0].querySelector('img')!.getAttribute('src')).toBe('/api/vod/image?size=w185&file=andy.jpg');
    expect(cards[1].querySelector('img')).toBeNull();

    doc.fire(cards[0], 'click');
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1].path).toBe(DETAIL_PATH);
    expect(calls[1].init).toEqual({ redirectOn401: false });
    expect(view.getState()).toMatchObject({ mode: 'detail', pending: false });
    expect(view.getState().person).toMatchObject({ tmdbId: 1, name: '刘德华', credits: 1 });
    expect(view.elements.backButton.textContent).toContain('返回演员列表');
    expect(view.elements.results.textContent).toContain('1961-09-27');
    expect(view.elements.results.textContent).toContain('中国香港');
    expect(view.elements.results.textContent).toContain('中国香港男演员、歌手。');
    expect(view.elements.results.textContent).toContain('电影 · 2002 · 饰 刘建明');
    expect(view.elements.results.textContent).toContain('★ 8.3');
    expect(view.elements.results.textContent).toContain('实际可播放情况以站内搜索结果为准');
    expect(view.elements.results.querySelector('.vpersonportrait img')!.getAttribute('src'))
      .toBe('/api/vod/image?size=w500&file=andy.jpg');
    expect(view.elements.results.querySelector('.vcredit img')!.getAttribute('src'))
      .toBe('/api/vod/image?size=w500&file=dao.jpg');

    // 作品卡片只做站内片名搜索：先恢复点播页，再填 search.value、调用 go('搜索') 等价物。
    doc.fire(view.elements.results.querySelector('.vcredit')!, 'click');
    expect(goCalls).toEqual(['无间道']);
    expect(searchInput.value).toBe('无间道');
    expect(view.getState().open).toBe(false);
    expect(head.hidden).toBe(false);
    expect(vodBody.hidden).toBe(false);
  });

  it('supports Esc: detail → candidates → close, and the back button mirrors it', async () => {
    const { doc, head, view } = setup();
    const v = view;
    await v.search('刘德华');
    await v.openPerson(1, { name: '刘德华' });
    expect(v.getState().mode).toBe('detail');

    doc.fire(doc.activeElement, 'keydown', { key: 'Escape' });
    expect(v.getState()).toMatchObject({ open: true, mode: 'search', pending: false });
    expect(v.elements.results.querySelectorAll('.vpersoncard')).toHaveLength(2);
    expect(doc.activeElement).toBe(v.elements.input);

    doc.fire(doc.activeElement, 'keydown', { key: 'Escape' });
    expect(v.getState().open).toBe(false);
    expect(head.hidden).toBe(false);

    await v.search('刘德华');
    await v.openPerson(1, { name: '刘德华' });
    doc.fire(v.elements.backButton, 'click');
    expect(v.getState()).toMatchObject({ open: true, mode: 'search' });
    doc.fire(v.elements.backButton, 'click');
    expect(v.getState().open).toBe(false);
  });

  it('wraps TMDB cast entries in real buttons (idempotent) and opens actor search on click', async () => {
    const { doc, vodBody, view, calls } = setup();
    const tmdb = doc.createElement('div');
    tmdb.className = 'vtmdb';
    const list = doc.createElement('ul');
    list.className = 'vtmdbcast';
    const li = doc.createElement('li');
    const face = doc.createElement('div');
    face.className = 'vtmdbface';
    face.append('刘');
    const strong = doc.createElement('strong');
    strong.textContent = '刘德华';
    const small = doc.createElement('small');
    small.textContent = '饰 刘建明';
    li.append(face, strong, small);
    list.append(li);
    tmdb.append(list);
    vodBody.append(tmdb);

    expect(view.enhanceCast(tmdb)).toBe(1);
    const button = li.querySelector('.vcastbutton')!;
    expect(button).not.toBeNull();
    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('data-people-actor')).toBe('刘德华');
    expect(button.querySelector('strong')!.textContent).toBe('刘德华');
    expect(button.querySelector('small')!.textContent).toBe('饰 刘建明');
    expect(li.children).toEqual([button]);
    expect(view.enhanceCast(tmdb)).toBe(0);
    expect(li.querySelectorAll('.vcastbutton')).toHaveLength(1);

    doc.fire(button.querySelector('strong')!, 'click');
    await flush();
    expect(view.getState()).toMatchObject({ open: true, mode: 'search', query: '刘德华' });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(SEARCH_PATH);
    expect(view.elements.input.value).toBe('刘德华');
  });

  it('shows disabled, empty, invalid and error states with retry; retry recovers', async () => {
    let mode: 'disabled' | 'empty' | 'boom' | 'ok' = 'disabled';
    const { view, calls } = setup((path: string) => {
      if (path.includes('?id=')) return { enabled: false, matched: false };
      if (mode === 'disabled') return { enabled: false, people: [] };
      if (mode === 'empty') return { enabled: true, matched: false, people: [] };
      if (mode === 'boom') throw { status: 502, message: 'TMDB 资料暂时不可用，请稍后重试' };
      return searchPayload();
    });

    await view.search('刘德华');
    expect(view.elements.results.textContent).toContain('演员资料暂不可用');
    expect(view.elements.results.textContent).toContain('未配置 TMDB');
    const retryDisabled = view.elements.results.querySelector('.vpeople-action');
    expect(retryDisabled).not.toBeNull();
    expect(retryDisabled!.textContent).toBe('重新检测');
    mode = 'ok';
    // Trigger the retry button via the same event path a user click takes.
    fakeClick(retryDisabled as FakeElement);
    await flush();
    expect(calls.length).toBe(2);
    expect(view.elements.results.querySelectorAll('.vpersoncard')).toHaveLength(2);

    mode = 'empty';
    await view.search('无此人');
    expect(view.elements.results.textContent).toContain('没有找到“无此人”');
    expect(view.elements.results.querySelector('.vpeople-action')!.textContent).toBe('重新搜索');

    mode = 'boom';
    const failed = await view.search('刘德华');
    expect(failed).toBe(false);
    expect(view.getState().error?.title).toBe('演员搜索失败');
    expect(view.elements.results.textContent).toContain('TMDB 资料暂时不可用，请稍后重试');
    expect(view.elements.results.querySelector('.vpeople-action')!.textContent).toBe('重试');
    mode = 'ok';
    fakeClick(view.elements.results.querySelector('.vpeople-action') as FakeElement);
    await flush();
    expect(view.elements.results.querySelectorAll('.vpersoncard')).toHaveLength(2);

    const before = calls.length;
    const invalid = await view.search('   ');
    expect(invalid).toBe(false);
    expect(calls.length).toBe(before);
    expect(view.elements.results.textContent).toContain('请输入演员姓名。');

    await view.search('刘德华');
    fakeClick(view.elements.results.querySelector('.vpersoncard') as FakeElement);
    await flush();
    await flush();
    expect(view.getState().mode).toBe('detail');
    expect(view.getState().error?.title).toBe('演员资料暂不可用');
    expect(view.elements.results.textContent).toContain('未配置 TMDB');
    expect(view.elements.results.querySelector('.vpeople-action')!.textContent).toBe('重新检测');
  });

  it('removes injected nodes/listeners on destroy and closes on the remote-control event', async () => {
    const { doc, win, root, head, nav, vodBody, view } = setup();
    expect(head.querySelector('.vpeople-entry')).not.toBeNull();
    await view.search('刘德华');
    view.close();

    // The vod.js remote handler emits this before opening a film; the panel must get out of the way first.
    view.open();
    win.emit('mytv:remote');
    expect(view.getState().open).toBe(false);
    expect(vodBody.hidden).toBe(false);

    view.open();
    view.destroy();
    expect(root.querySelector('.vpeople-entry')).toBeNull();
    expect(root.querySelector('.vpeople')).toBeNull();
    expect(head.classList.contains('has-people')).toBe(false);
    expect(head.hidden).toBe(false);
    expect(nav.hidden).toBe(false);
    expect((doc.listeners.get('keydown:capture') || [])).toHaveLength(0);
  });
});

/** Click dispatch helper that goes through FakeDocument (set by setup() as global document). */
function fakeClick(target: FakeElement): void {
  (globalThis as any).document.fire(target, 'click');
}
