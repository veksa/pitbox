import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {fillRoute, isAppLink, parseFlow, tokenize, unquote, validateFlow} from './flows/flow.ts';
import {runFlow, type FlowHost} from './flows/run.ts';
import {WaitTimeout, type DeviceUi, type Spent} from './ui/device.ts';
import {fmtFlow} from './format.ts';
import {intentExtras} from './drivers/android/driver.ts';
import {buildSnapshot, closest, diffSnapshots, resolveTarget, selectorFor, type UiNode, type UiWindow, outFromUnder} from './ui/snapshot.ts';

const windows: UiWindow[] = [
  {type: 'system', title: '', pkg: 'com.android.systemui'},
  {type: 'app', title: '', pkg: 'com.example.app'},
];

const nodes: UiNode[] = [
  {p: -1, w: 0, c: 'FrameLayout', b: [0, 0, 1080, 60], id: 'status_bar'},
  {p: -1, w: 1, c: 'FrameLayout', b: [0, 0, 1080, 2400]},
  {p: 1, w: 1, c: 'TextView', b: [40, 100, 600, 160], t: 'Popular items'},
  {p: 1, w: 1, c: 'ViewGroup', b: [40, 2000, 1040, 2120], id: 'get-started', f: 'cf'},
  {p: 3, w: 1, c: 'TextView', b: [400, 2030, 700, 2090], t: 'Get started'},
  {p: 1, w: 1, c: 'EditText', b: [40, 300, 1040, 380], h: 'Email', f: 'cfe'},
  {p: 1, w: 1, c: 'ImageView', b: [900, 100, 1000, 160], d: 'Search', f: 'c'},
];

describe('snapshot', () => {
  it('folds a text into the view that only carries an id around it, and drops a text its parent already says', () => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const snap = buildSnapshot(w, [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 50], id: 'banner-title'},
      {p: 0, w: 0, c: 'Other', b: [0, 0, 400, 50]},
      {p: 1, w: 0, c: 'StaticText', b: [0, 0, 400, 50], t: 'Welcome'},
      {p: -1, w: 0, c: 'Other', b: [0, 700, 100, 800], id: 'footer-home', t: 'Home'},
      {p: 3, w: 0, c: 'StaticText', b: [0, 760, 100, 800], t: 'Home'},
    ]);
    expect(snap.lines).toEqual(['@e1 view "Welcome" #banner-title', '@e2 view "Home" #footer-home']);
    // iOS: the text as the view's sibling in the same rectangle.
    const ios = buildSnapshot(w, [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 300], id: 'banner'},
      {p: 0, w: 0, c: 'Other', b: [100, 50, 300, 80], id: 'banner-title'},
      {p: 0, w: 0, c: 'Text', b: [100, 50, 300, 80], t: 'Welcome'},
      {p: 0, w: 0, c: 'Text', b: [100, 90, 300, 120], t: 'Sign in to continue'},
      {p: 0, w: 0, c: 'Text', b: [100, 130, 300, 160], t: 'WHAT YOU GET'},
      {p: 0, w: 0, c: 'Other', b: [100, 130, 300, 160], id: 'intro-title'},
    ]);
    expect(ios.lines).toEqual(['@e1 view #banner', '@e2 view "Welcome" #banner-title', '@e3 text "Sign in to continue"', '@e4 view "WHAT YOU GET" #intro-title']);
    expect(resolveTarget(snap, 'text=Welcome').ref).toBe('@e1');
    expect(resolveTarget(snap, 'id=banner-title').ref).toBe('@e1');
  });

  it('drops the iOS scroll indicators and keeps the position of a long list on its line', () => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const snap = buildSnapshot(w, [
      {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 800], f: 's', id: 'feed'},
      {p: 0, w: 0, c: 'Other', b: [390, 0, 400, 800], t: 'Vertical scroll bar, 3 pages', d: '40%'},
      {p: 0, w: 0, c: 'Other', b: [0, 790, 400, 800], t: 'Horizontal scroll bar, 1 page', d: '0%'},
      {p: -1, w: 0, c: 'ScrollView', b: [0, 800, 400, 900], f: 's', id: 'chips'},
      {p: 3, w: 0, c: 'Other', b: [390, 800, 400, 900], t: 'Vertical scroll bar, 1 page', d: '0%'},
    ]);
    expect(snap.lines).toEqual(['@e1 list #feed [3 pages 40%]', '@e2 list #chips']);
  });

  const snap = buildSnapshot(windows, nodes, {height: 2400});

  it('folds a button with its label, hides system bars, keeps hints and ids', () => {
    expect(snap.lines).toEqual(['@e1 text "Popular items"', '@e2 button "Get started" #get-started', '@e3 field hint "Email"', '@e4 button "Search"']);
  });

  it('drops child texts a control description already carries, keeps children with ids', () => {
    const rn: UiNode[] = [
      {p: -1, w: 1, c: 'ViewGroup', b: [0, 0, 1080, 400], d: 'The Blue Box, 11 parts', id: 'hero', f: 'c'},
      {p: 0, w: 1, c: 'TextView', b: [0, 300, 500, 340], t: 'The Blue Box', id: 'hero-title'},
      {p: 0, w: 1, c: 'TextView', b: [0, 340, 500, 380], t: '11 parts'},
    ];
    expect(buildSnapshot(windows, rn).lines).toEqual(['@e1 button "The Blue Box, 11 parts" #hero', '@e2 text "The Blue Box" #hero-title']);
  });

  it('takes a view whose apple accessibility value is its checked state as a checkable control', () => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const list = buildSnapshot(w, [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 800]},
      {p: 0, w: 0, c: 'Other', b: [0, 0, 400, 100], id: 'dark', t: 'Dark', d: 'radio button, checked', f: 'c'},
      {p: 0, w: 0, c: 'Other', b: [0, 100, 400, 200], id: 'light', t: 'Light', d: 'radio button, unchecked', f: 'c'},
      {p: 0, w: 0, c: 'Other', b: [0, 200, 400, 300], id: 'note', t: 'Note', d: 'Read it, checked by hand later'},
    ]);
    expect(resolveTarget(list, 'id=dark [on]').index).toBe(1);
    expect(resolveTarget(list, 'id=light [off]').index).toBe(2);
    expect(() => resolveTarget(list, 'id=light [on]')).toThrow(/none \[on\]/);
    expect(() => resolveTarget(list, 'id=note [off]')).toThrow(/none \[off\]/);
    expect(list.lines.find(l => l.includes('#dark'))).toMatch(/\[on\]$/);
  });

  it('narrows a selector by state, place, regex and a relation to another selector', () => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const list = buildSnapshot(w, [
      {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 800], f: 's', id: 'cart'},
      {p: 0, w: 0, c: 'Row', b: [0, 0, 400, 100]},
      {p: 1, w: 0, c: 'TextView', b: [10, 10, 200, 90], t: 'Chair'},
      {p: 1, w: 0, c: 'Button', b: [300, 10, 390, 90], t: 'Add', f: 'c'},
      {p: 0, w: 0, c: 'Row', b: [0, 100, 400, 200]},
      {p: 4, w: 0, c: 'TextView', b: [10, 110, 200, 190], t: 'Lamp'},
      {p: 4, w: 0, c: 'Button', b: [300, 110, 390, 190], t: 'Add', f: 'c'},
      {p: 0, w: 0, c: 'CheckBox', b: [10, 210, 390, 290], id: 'terms', t: 'I agree', f: 'cxX'},
      {p: 0, w: 0, c: 'CheckBox', b: [10, 310, 390, 390], id: 'news', t: 'Send news', f: 'cx'},
      {p: 0, w: 0, c: 'Button', b: [10, 410, 390, 490], id: 'pay', t: 'Pay', f: 'cd'},
      {p: 0, w: 0, c: 'TextView', b: [10, 510, 150, 590], t: 'Total'},
      {p: 0, w: 0, c: 'TextView', b: [250, 510, 390, 590], t: '$42.10'},
      {p: 0, w: 0, c: 'TextView', b: [10, 610, 390, 690], t: 'Order #1234 placed'},
      {p: 0, w: 0, c: 'TextView', b: [10, 700, 390, 790], t: 'Inbox [2]'},
    ]);
    expect(resolveTarget(list, 'text=Add in text=Lamp').index).toBe(6);
    expect(resolveTarget(list, 'text=Add in text=Chair').index).toBe(3);
    expect(resolveTarget(list, 'text=Add [2]').index).toBe(6);
    expect(resolveTarget(list, 'text=Lamp in id=cart').index).toBe(5);
    expect(resolveTarget(list, 'id=terms [on]').index).toBe(7);
    expect(resolveTarget(list, 'text~=e [off]').index).toBe(8);
    expect(resolveTarget(list, 'id=pay [disabled]').index).toBe(9);
    expect(() => resolveTarget(list, 'id=pay [enabled]')).toThrow(/1 node matches "id=pay", none \[enabled\]: @e\d+ button "Pay" #pay \[disabled\]/);
    expect(() => resolveTarget(list, 'id=news [on]')).toThrow(/none \[on\]/);
    expect(resolveTarget(list, 'text~=/^\\$\\d+\\.\\d\\d$/ right-of text=Total').index).toBe(11);
    expect(resolveTarget(list, 'text~=/order #\\d+/').index).toBe(12);
    expect(resolveTarget(list, 'text=Add below text=Chair').index).toBe(6);
    expect(resolveTarget(list, 'text=Add above text=Lamp').index).toBe(3);
    expect(resolveTarget(list, 'text=Chair left-of text=Add [1]').index).toBe(2);
    // A text that ends in brackets is still found as written.
    expect(resolveTarget(list, 'text=Inbox [2]').index).toBe(13);
    // Plain words holding a relation word stay one selector.
    expect(() => resolveTarget(list, 'Log in to continue')).toThrow(/nothing matches "Log in to continue"/);
    expect(() => resolveTarget(list, 'text~=/[/')).toThrow(/bad regular expression/);
    // The recorder names a repeated control by the row it is in, not by a point.
    expect(selectorFor(list, 6)).toBe('text="Add" in text="Lamp"');
    expect(selectorFor(list, 3)).toBe('text="Add" in text="Chair"');
  });

  it("shows a field's error on its line and finds the field by it, and a toast in a window of its own", () => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'toast', title: '', pkg: 'com.example.app'}];
    const snap = buildSnapshot(w, [
      {p: -1, w: 0, c: 'EditText', b: [0, 0, 400, 80], id: 'name', t: 'R2D2', er: 'Letters only', f: 'cfe'},
      {p: -1, w: 1, c: 'Toast', b: [40, 800, 360, 880], t: 'Not greeted'},
    ]);
    expect(snap.lines).toEqual(['@e1 field "R2D2" error "Letters only" #name', '— toast', '@e2 toast "Not greeted"']);
    expect(resolveTarget(snap, 'text="Letters only"').index).toBe(0);
    expect(resolveTarget(snap, 'text~=letters').index).toBe(0);
    expect(resolveTarget(snap, 'text="Not greeted"').index).toBe(1);
  });

  it('resolves refs, ids, text, labels, words and points', () => {
    expect(resolveTarget(snap, '@e2')).toMatchObject({x: 540, y: 2060});
    expect(resolveTarget(snap, 'id=get-started')).toMatchObject({x: 540, y: 2060});
    // The button its line quotes, not the text folded into it.
    expect(resolveTarget(snap, 'text="Get started"').node?.id).toBe('get-started');
    expect(resolveTarget(snap, 'label=search').node?.d).toBe('Search');
    // The line quotes a textless control's label, so `text=` finds it by what the agent read.
    expect(resolveTarget(snap, 'text=Search').node?.d).toBe('Search');
    expect(resolveTarget(snap, 'popular').node?.t).toBe('Popular items');
    expect(resolveTarget(snap, '10,20')).toEqual({x: 10, y: 20});
    expect(() => resolveTarget(snap, '@e99')).toThrow(/fresh one/);
  });

  it('finds an iOS element by its accessibility label, which the Apple runner reports as its text', () => {
    // A static text and a button as the Apple runner sends them: the label as `t`, a value as `d`.
    const ios = buildSnapshot([{type: 'app', title: 'MyApp', pkg: 'com.example.app'}], [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 800]},
      {p: 0, w: 0, c: 'StaticText', b: [0, 100, 400, 140], t: 'A reel about my morning run'},
      {p: 0, w: 0, c: 'Button', b: [0, 200, 400, 240], t: 'Volume', d: '50%', f: 'c'},
    ]);
    expect(resolveTarget(ios, 'label~=morning').node?.t).toBe('A reel about my morning run');
    expect(resolveTarget(ios, 'label=volume').node?.t).toBe('Volume');
    // A label that matches somewhere is not widened to text.
    expect(resolveTarget(ios, 'label~=50').node?.t).toBe('Volume');
    expect(() => resolveTarget(ios, 'label~=nowhere')).toThrow(/nothing matches/);
  });

  it('prefers the button of an alert on top to the row behind it with the same text', () => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: '', pkg: 'com.apple.springboard'}];
    const alert = buildSnapshot(w, [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 800]},
      {p: 0, w: 0, c: 'Button', b: [0, 600, 400, 650], t: 'Sign out', id: 'settings-sign-out', f: 'c'},
      {p: 0, w: 0, c: 'Alert', b: [60, 300, 340, 500], t: 'Sign out?'},
      {p: 2, w: 0, c: 'Button', b: [60, 450, 200, 500], t: 'Cancel', f: 'c'},
      {p: 2, w: 0, c: 'Button', b: [200, 450, 340, 500], t: 'Sign out', f: 'c'},
      {p: 0, w: 0, c: 'Button', b: [0, 700, 400, 750], t: 'Allow', f: 'c'},
      {p: -1, w: 1, c: 'Button', b: [200, 400, 340, 440], t: 'Allow', f: 'c'},
    ]);
    expect(resolveTarget(alert, 'text=Sign out').index).toBe(4);
    expect(resolveTarget(alert, 'Sign out').index).toBe(4);
    // The shell's alert is above the whole app.
    expect(resolveTarget(alert, 'text=Allow').index).toBe(6);
    // A match only behind the alert is still found.
    expect(resolveTarget(alert, 'id=settings-sign-out').index).toBe(1);
  });

  it('prefers a match a tap reaches to an interactive one a page is drawn over', () => {
    // As an Android tree lists a page slid over the screen it covers: every view of the screen behind is still
    // there, a row that repeats the page's text among them, and the page's views paint over it (`z`).
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const paged = buildSnapshot(w, [
      {p: -1, w: 0, c: 'View', b: [0, 0, 1080, 2400], z: 0},
      {p: 0, w: 0, c: 'ScrollView', b: [0, 0, 1080, 2400], id: 'home', f: 's', z: 1},
      {p: 1, w: 0, c: 'ViewGroup', b: [0, 1500, 1080, 1700], id: 'recent-row', d: 'Chat 1, Here is what I found', f: 'c', z: 2},
      {p: 0, w: 0, c: 'View', b: [0, 0, 1080, 2400], id: 'page', z: 3},
      {p: 3, w: 0, c: 'TextView', b: [40, 400, 960, 1100], t: 'Here is what I found and what I did next.', z: 4},
      {p: 3, w: 0, c: 'TextView', b: [40, 1450, 960, 1750], t: 'Here is what I found, again.', z: 5},
    ]);
    expect(resolveTarget(paged, 'text~="Here is what I found"').index).toBe(4);
    // Alone, the row behind is still found (a press then says what covers it).
    expect(resolveTarget(paged, 'id=recent-row').index).toBe(2);
  });

  it('prefers a match in sight to the first in reading order, scrolled half out of the top of its list', () => {
    // An Apple tree: the list's first message runs on above the list's top, under the header, its centre out of sight.
    const scrolled = buildSnapshot([{type: 'app', title: '', pkg: 'com.example.app'}], [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 800]},
      {p: 0, w: 0, c: 'ScrollView', b: [0, 200, 400, 700], id: 'timeline', f: 's'},
      {p: 1, w: 0, c: 'StaticText', b: [0, 40, 400, 260], t: 'Here is what I found.'},
      {p: 1, w: 0, c: 'StaticText', b: [0, 400, 400, 600], t: 'Here is what I found, again.'},
    ]);
    expect(resolveTarget(scrolled, 'text~="Here is what I found"').index).toBe(3);
    // The place among the matches stays the reading order's.
    expect(resolveTarget(scrolled, 'text~="Here is what I found" [1]').index).toBe(2);
  });

  it("prefers the button of React Native's alert, listed after the screen and nested in its scroll views", () => {
    // As an iOS runner reads Alert.alert: the screen stays in the tree, the alert follows it in the same window
    // with its title and its buttons each in a scroll view of their own.
    const rn = buildSnapshot([{type: 'app', title: '', pkg: 'com.example.app'}], [
      {p: -1, w: 0, c: 'Other', b: [0, 0, 402, 874], id: 'content-list'},
      {p: 0, w: 0, c: 'Button', b: [16, 400, 386, 440], t: 'Remove', id: 'remove', f: 'c'},
      {p: -1, w: 0, c: 'Alert', b: [41, 388, 361, 514], t: 'Remove the row?'},
      {p: 2, w: 0, c: 'ScrollView', b: [41, 388, 361, 434], f: 's'},
      {p: 3, w: 0, c: 'Text', b: [71, 410, 331, 430], t: 'Remove the row?'},
      {p: 2, w: 0, c: 'ScrollView', b: [41, 434, 361, 514], f: 's'},
      {p: 5, w: 0, c: 'Button', b: [57, 450, 197, 498], t: 'Cancel', f: 'c'},
      {p: 5, w: 0, c: 'Button', b: [205, 450, 345, 498], t: 'Remove', f: 'c'},
    ]);
    expect(resolveTarget(rn, 'text=Remove').index).toBe(7);
    expect(resolveTarget(rn, 'Remove').index).toBe(7);
  });

  it('finds a control by the label folded in from its children, as its line quotes it', () => {
    const folded = buildSnapshot(windows, [
      {p: -1, w: 1, c: 'View', b: [0, 0, 200, 100], f: 'c'},
      {p: 0, w: 1, c: 'ImageView', b: [10, 10, 60, 60], d: 'Close'},
    ]);
    expect(folded.lines).toEqual(['@e1 button "Close"']);
    expect(resolveTarget(folded, 'text=Close')).toMatchObject({index: 0, ref: '@e1'});
    expect(resolveTarget(folded, 'Close').index).toBe(0);
  });

  it('matches text with no-break spaces the way lines show it', () => {
    const nb = buildSnapshot(windows, [{p: -1, w: 1, c: 'Button', b: [0, 0, 100, 40], t: 'About\u00a0this  device', f: 'c'}]);
    expect(nb.lines).toEqual(['@e1 button "About this device"']);
    expect(resolveTarget(nb, 'About this device').node?.c).toBe('Button');
    expect(resolveTarget(nb, 'text="about this device"').node?.c).toBe('Button');
    expect(() => resolveTarget(snap, 'text=Nope')).toThrow(/nothing matches/);
  });

  it('names the closest controls when a selector matches nothing, and nothing when none is alike', () => {
    expect(() => resolveTarget(snap, 'id=getStarted')).toThrow('closest: @e2 button "Get started" #get-started → id=get-started');
    expect(() => resolveTarget(snap, 'text="Get started now"')).toThrow(/closest: @e2 button "Get started"/);
    // A label the agent remembered as text.
    expect(closest(snap, 'text=Serch')[0]).toMatchObject({ref: '@e4', selector: 'label="Search"'});
    expect(closest(snap, 'id=checkout')).toEqual([]);
    expect(() => resolveTarget(snap, 'id=checkout')).toThrow(/^nothing matches "id=checkout"$/);
    expect(closest(snap, '@e9')).toEqual([]);
    // A window's own container is on every screen: never offered for a list that went missing.
    const root = buildSnapshot(windows, [{p: -1, w: 1, c: 'FrameLayout', b: [0, 0, 1080, 2400], id: 'content'}, {p: 0, w: 1, c: 'TextView', b: [0, 0, 500, 80], t: 'Title'}]);
    expect(closest(root, 'id=content_list')).toEqual([]);
  });

  it('says a Compose screen hides its test tags when an id selector misses there', () => {
    const compose = buildSnapshot(windows, [
      {p: -1, w: 1, c: 'AndroidComposeView', b: [0, 0, 1080, 2400]},
      {p: 0, w: 1, c: 'View', b: [0, 100, 1080, 200], t: 'Sign in', f: 'c'},
    ]);
    expect(() => resolveTarget(compose, 'id=sign-in')).toThrow(/testTagsAsResourceId = true.*closest: @e1 button "Sign in"/);
    const tagged = buildSnapshot(windows, [
      {p: -1, w: 1, c: 'AndroidComposeView', b: [0, 0, 1080, 2400]},
      {p: 0, w: 1, c: 'View', b: [0, 100, 1080, 200], t: 'Sign in', id: 'sign-in-button', f: 'c'},
    ]);
    expect(() => resolveTarget(tagged, 'id=sign-in')).toThrow(/^nothing matches "id=sign-in" — closest: @e1 button "Sign in" #sign-in-button → id=sign-in-button$/);
  });

  /** Two answers' worth of the same quick replies, each text on two lines: every selector made for one needs a proof. */
  const repeatedReplies = (n: number) => {
    const w: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const list: UiNode[] = [{p: -1, w: 0, c: 'Window', b: [0, 0, 400, 4000]}];
    for (let copy = 0; copy < 2; copy++) {
      const row = list.push({p: 0, w: 0, c: 'Other', b: [0, copy * 2000, 400, copy * 2000 + 1900]}) - 1;
      for (let i = 0; i < n; i++) list.push({p: row, w: 0, c: 'Button', f: 'c', t: `🤷 Option ${i},\nnever studied it`, b: [0, copy * 2000 + i * 50, 400, copy * 2000 + i * 50 + 40]});
    }
    return buildSnapshot(w, list, {height: 4000});
  };

  it('names the closest controls in bounded time on a screen of many alike controls whose proofs need quoting', () => {
    const replies = repeatedReplies(20);
    const t0 = Date.now();
    // Used to recurse without end: a proof of a suggestion missed, and its miss asked for a hint of its own.
    expect(() => resolveTarget(replies, 'text="Option, never studied"')).toThrow(/^nothing matches "text="Option, never studied"" — closest: @e\d+ button "🤷 Option/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('proves the selector it records for a repeated text with a line break or quotes in it', () => {
    const replies = repeatedReplies(2);
    // The second copy of "Option 1": a JSON-quoted text with its line break, narrowed by its place.
    expect(selectorFor(replies, 6)).toBe('text="🤷 Option 1,\\nnever studied it" [2]');
    expect(resolveTarget(replies, 'text="🤷 Option 1,\\nnever studied it" [2]').index).toBe(6);
    const quoted = buildSnapshot(windows, [
      {p: -1, w: 1, c: 'FrameLayout', b: [0, 0, 1080, 2400]},
      {p: 0, w: 1, c: 'Button', b: [0, 100, 1080, 200], t: 'Say "hi"', f: 'c'},
    ]);
    expect(resolveTarget(quoted, 'text="Say \\"hi\\""').ref).toBe('@e1');
  });

  it('takes a quoted value of text~= as it takes one of text=, and a stray quote as before', () => {
    expect(resolveTarget(snap, 'text~="Get start"').ref).toBe('@e2');
    expect(resolveTarget(snap, "text~='get start'").ref).toBe('@e2');
    expect(resolveTarget(snap, 'text="Get started"').ref).toBe('@e2');
    expect(resolveTarget(snap, 'text~="Get start').ref).toBe('@e2');
    expect(() => resolveTarget(snap, 'text~="Get going"')).toThrow(/^nothing matches "text~="Get going""/);
  });

  it('misses without a hint when only asked whether a selector matches', () => {
    expect(() => resolveTarget(snap, 'id=getStarted', {hint: false})).toThrow(/^nothing matches "id=getStarted"$/);
  });

  it('records stable selectors: id, then unique text, then label', () => {
    expect(selectorFor(snap, 3)).toBe('id=get-started');
    expect(selectorFor(snap, 2)).toBe('text="Popular items"');
    expect(selectorFor(snap, 6)).toBe('label="Search"');
  });

  it('diffs: added lines with refs, removed lines without, whole screen when most changed', () => {
    const after = buildSnapshot(windows, [...nodes, {p: 1, w: 1, c: 'TextView', b: [40, 500, 600, 560], t: 'Saved'}]);
    const d = diffSnapshots(snap, after);
    expect(d).toEqual({changed: true, full: false, lines: ['+ @e5 text "Saved"']});
    expect(diffSnapshots(snap, snap).changed).toBe(false);
    const other = buildSnapshot(windows, [{p: -1, w: 1, c: 'TextView', b: [0, 0, 10, 10], t: 'Another screen'}]);
    expect(diffSnapshots(snap, other).full).toBe(true);
  });
});

describe('flows', () => {
  it('tokenizes quoted values and keeps quotes on selectors', () => {
    expect(tokenize('fill text="E mail" "a b@example.test"')).toEqual(['fill', 'text="E mail"', '"a b@example.test"']);
    expect(tokenize("press 'Get started'")).toEqual(['press', "'Get started'"]);
    expect(() => tokenize('press "open')).toThrow(/unclosed/);
  });

  it('fills routes and refuses missing parameters', () => {
    expect(fillRoute('item', 'myapp://item/{id}?t={t}', {id: '42', t: 'a b'})).toBe('myapp://item/42?t=a%20b');
    expect(() => fillRoute('item', 'myapp://item/{id}', {})).toThrow(/needs id/);
  });

  it("puts a route's parameters the template does not name in the link's query", () => {
    expect(fillRoute('step', 'myapp://start/{step}', {step: 'style', title: 'Serif Display', mood: '0.33'})).toBe('myapp://start/style?title=Serif%20Display&mood=0.33');
    // After the template's own query, and before its fragment.
    expect(fillRoute('item', 'myapp://item/{id}?t={t}', {id: '42', t: 'a', q: 'x&y=z'})).toBe('myapp://item/42?t=a&q=x%26y%3Dz');
    expect(fillRoute('item', 'myapp://item?', {id: '42'})).toBe('myapp://item?id=42');
    expect(fillRoute('item', 'https://example.test/item/{id}#top', {id: '7', ref: 'flow'})).toBe('https://example.test/item/7?ref=flow#top');
    // An empty extra is left out; an empty named one is filled as it is.
    expect(fillRoute('step', 'myapp://start/{step}', {step: '', handle: ''})).toBe('myapp://start/');
    expect(fillRoute('step', 'myapp://start/{step}', {step: 'a', handle: '', seed: '3'})).toBe('myapp://start/a?seed=3');
    // A template that names every parameter is as before.
    expect(fillRoute('item', 'myapp://item/{id}', {id: 'a b'})).toBe('myapp://item/a%20b');
  });

  it("tells a link into the app (its scheme or a route's) from another app's link and from the connect link", () => {
    const routes = {item: 'myapp://item/{id}', web: 'https://example.test/item/{id}'};
    expect(isAppLink('MyApp://item/42', {scheme: 'myapp'}, undefined)).toBe(true);
    expect(isAppLink('myapp://item/42', undefined, routes)).toBe(true);
    expect(isAppLink('https://example.test/item/42', undefined, routes)).toBe(true);
    expect(isAppLink('otherapp://x', {scheme: 'myapp'}, routes)).toBe(false);
    expect(isAppLink('pitbox.com.example.app://connect?devserver=localhost:8081', {scheme: 'pitbox.com.example.app'}, undefined)).toBe(false);
    expect(isAppLink('com.example.app', {scheme: 'myapp'}, routes)).toBe(false);
  });

  it('substitutes parameters and validates before running', () => {
    const steps = parseFlow('# sign in\nfill id=email ${user}\nscroll down until text=Done\nfly away', {user: 'u@example.test'});
    expect(steps[0]).toMatchObject({line: 2, cmd: 'fill', args: ['id=email', 'u@example.test']});
    expect(validateFlow(steps)).toEqual([expect.stringMatching(/^line 4: unknown step "fly"/)]);
    expect(() => parseFlow('press ${missing}')).toThrow(/missing flow parameter/);
  });

  it('keeps a parameter with spaces or quotes in the token it stands in', () => {
    const [fill] = parseFlow('fill id=name ${name}', {name: 'John Doe'});
    expect(fill).toMatchObject({cmd: 'fill', args: ['id=name', 'John Doe']});
    const [quoted] = parseFlow('fill id=bio "${bio}"', {bio: 'say "hi" \\ bye'});
    expect(unquote(quoted!.args[1]!)).toBe('say "hi" \\ bye');
  });

  const fakeHost = (screens: string[][]) => {
    let screen = 0;
    const calls: string[] = [];
    const snapshotOf = () => buildSnapshot(windows, screens[screen]!.map((t, i) => ({p: -1, w: 1, c: 'TextView', b: [0, i * 100, 500, i * 100 + 80], t, f: 'c'})));
    const ui = {
      snapshot: async () => snapshotOf(),
      press: async (sel: string) => {
        resolveTarget(snapshotOf(), sel);
        calls.push(`press ${sel}`);
        screen = Math.min(screen + 1, screens.length - 1);
      },
      fill: async (sel: string, text: string) => void calls.push(`fill ${sel} ${text}`),
      wait: async (sel: string, o: {gone?: boolean}) => {
        const found = snapshotOf().lines.some(l => l.includes(sel.replace(/^text=/, '').replace(/"/g, '')));
        if (sel.includes('broken')) throw new Error('the runner went away');
        if (found === !!o.gone) throw new WaitTimeout(`timed out waiting for ${sel}`);
        return {ms: 0, snapshot: snapshotOf()};
      },
      focus: async () => ({}),
      crashesSince: async () => [],
    } as unknown as DeviceUi;
    const host: FlowHost = {
      ui: async () => ui,
      open: async (t, r, args) => void calls.push(`open ${t ?? ''}${r ? '!' : ''}${args ? ` ${JSON.stringify(args)}` : ''}`),
      goto: async (route, p) => void calls.push(`goto ${route} ${JSON.stringify(p)}`),
      signIn: async () => ({ok: true, steps: 1, ms: 0, notes: []}),
      tool: async (name, p) => ({code: 0, output: name === 'sql' ? `rows: ${p.query?.length}` : ''}),
      loadFlow: () => 'press text=Next',
      state: async () => undefined,
      setDevice: async (d: string) => void calls.push(`device ${d}`),
      visual: async () => ({status: 'match'}),
      screenshot: async n => `/shots/${n}.jpg`,
      reshape: async (op, v) => void calls.push(`${op} ${v}`),
      perf: async reset => {
        calls.push(`perf${reset ? ' reset' : ''}`);
        return {data: {janky: 7.5, js: {busyMs: 120}, react: {commits: 2, renderMs: 9, counts: {Row: 41}, mounts: {Row: 3}, heap: {liveBefore: 4 * 1048576, liveAfter: 5.5 * 1048576, allocated: 20 * 1048576}}}, text: 'frames 100 · janky 7.5%'};
      },
    };
    return {host, calls};
  };

  it('changes the device settings from a flow step, as the settings tool takes them, and says what it did', async () => {
    const {host, calls} = fakeHost([['Home']]);
    const asked: Record<string, string>[] = [];
    const settings = async (p: Record<string, string>) => (asked.push(p), Object.keys(p).map(k => `${k} ${p[k]}`));
    const r = await runFlow({...host, settings}, 'settings reduceMotion=true\nios: settings reduceMotion=false dark="true"\nexpect text=Home');
    expect(r).toMatchObject({ok: true, steps: 3});
    expect(asked).toEqual([{reduceMotion: 'true'}, {reduceMotion: 'false', dark: 'true'}]);
    expect(r.notes).toContain('line 1 (settings reduceMotion=true): reduceMotion true');
    expect(calls).toEqual([]);
    // A host that cannot change settings says so at the step.
    expect((await runFlow(host, 'settings reduceMotion=true')).failed?.error).toMatch(/settings is not available here/);
  });

  it('sets network rules and opens a push from a flow, and takes the rules off once, when the outermost run ends, failed or not', async () => {
    const {host} = fakeHost([['Home']]);
    const asked: unknown[] = [];
    const full: FlowHost = {
      ...host,
      loadFlow: () => 'net fail /feed status=503',
      net: async p => void asked.push(p),
      push: async p => void asked.push(p),
      done: async () => void asked.push('done'),
    };
    expect((await runFlow(full, 'net fail * kind=ws\nrun inner\npush tap "Anna B" expect=app\nnet offline')).ok).toBe(true);
    expect(asked).toEqual([
      {action: 'fail', match: '*', kind: 'ws'},
      {action: 'fail', match: '/feed', status: '503'},
      {action: 'tap', title: 'Anna B', expect: 'app'},
      {action: 'offline', match: undefined},
      'done',
    ]);
    asked.length = 0;
    expect((await runFlow(full, 'net offline\nexpect text=broken')).ok).toBe(false);
    expect(asked.at(-1)).toBe('done');
    expect(validateFlow(parseFlow('net\npush soon'))).toEqual([expect.stringMatching(/^line 1: net fail/), expect.stringMatching(/^line 2: push send/)]);
  });

  it('checks a settings step before the run: key=value pairs, at least one', () => {
    expect(validateFlow(parseFlow('settings reduceMotion=true dark=false\nsettings fontScale=1.3'))).toEqual([]);
    expect(validateFlow(parseFlow('settings\nsettings reduceMotion\nsettings reduceMotion= dark=true'))).toEqual([
      'line 1: settings key=value…, like settings reduceMotion=true dark=true',
      'line 2: settings key=value…, like settings reduceMotion=true dark=true',
      'line 3: settings key=value…, like settings reduceMotion=true dark=true',
    ]);
    expect(validateFlow(parseFlow('settings grant=microphone grant=camera'))).toEqual(['line 1: settings takes one grant= in a step: write another settings step for the second']);
  });

  it('ends a run whose step never finishes with an error at the step limit, and bounds the look at the screen after it', async () => {
    const {stepTiming} = await import('./flows/run.ts');
    const saved = {...stepTiming};
    Object.assign(stepTiming, {defaultMs: 200, graceMs: 100, longMs: 300});
    try {
      const {host} = fakeHost([['Home']]);
      const ui = await host.ui();
      // A runner that stopped answering: neither the press nor the screen ever comes back.
      Object.assign(ui, {press: () => new Promise(() => undefined), snapshot: () => new Promise(() => undefined)});
      const lines: string[] = [];
      const t0 = Date.now();
      const r = await runFlow({...host, log: l => lines.push(l)}, 'press text=Home\nexpect text=Home');
      expect(r.ok).toBe(false);
      expect(r.failed).toMatchObject({line: 1, step: 'press text=Home'});
      expect(r.failed?.error).toMatch(/^line 1 \(press text=Home\) did not finish in 0\.2s: the device, its runner or the app stopped answering/);
      expect(r.failed?.screen).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(31_000);
      expect(lines).toEqual(['run: 2 steps', 'line 1: press text=Home', expect.stringMatching(/^line 1 failed after 0\.\ds: line 1 \(press text=Home\) did not finish/), expect.stringMatching(/^run failed at line 1 in /)]);
    } finally {
      Object.assign(stepTiming, saved);
    }
  }, 40_000);

  it('gives each step a limit from the time it names, a long one to steps that start things, none to a nested run', async () => {
    const {stepLimitMs, stepTiming} = await import('./flows/run.ts');
    const limit = (t: string) => stepLimitMs(parseFlow(t)[0]!);
    expect(limit('wait id=chat 30')).toBe(30_000 + stepTiming.graceMs);
    expect(limit('wait id=chat')).toBe(10_000 + stepTiming.graceMs);
    expect(limit('wait 4s')).toBe(4000 + stepTiming.graceMs);
    expect(limit('sleep 2s')).toBe(2000 + stepTiming.graceMs);
    expect(limit('press text=Go')).toBe(stepTiming.defaultMs);
    expect(limit('press? text=Allow 5')).toBe(5000 + stepTiming.defaultMs);
    expect(limit('open!')).toBe(stepTiming.longMs);
    expect(limit('tool migrate')).toBe(stepTiming.longMs);
    expect(limit('retry 3 press text=Go')).toBe(3 * stepTiming.defaultMs);
    expect(limit('run sign-in')).toBeUndefined();
  });

  it('logs each step of a run as it starts and ends, and the run with its outcome', async () => {
    const {host} = fakeHost([['Home'], ['Next']]);
    const lines: string[] = [];
    const r = await runFlow({...host, log: l => lines.push(l)}, 'press text=Home\nexpect text=Next');
    expect(r.ok).toBe(true);
    expect(lines.map(l => l.replace(/\d+\.\ds/g, 'Ns'))).toEqual(['run: 2 steps', 'line 1: press text=Home', 'line 1 done in Ns', 'line 2: expect text=Next', 'line 2 done in Ns', 'run ok: 2 steps in Ns']);
  });

  it('passes the stricter checks with every example flow', () => {
    const root = path.join(import.meta.dirname, '..', 'examples');
    const flows = fs.readdirSync(root).flatMap(app => {
      const dir = path.join(app, 'flows');
      return fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.flow')).map(f => path.join(dir, f)) : [];
    });
    expect(flows.length).toBeGreaterThan(10);
    for (const f of flows) expect(validateFlow(parseFlow(fs.readFileSync(path.join(root, f), 'utf8'), new Proxy({}, {get: () => 'x'}))), f).toEqual([]);
  });

  it('reads sleep as milliseconds or with a unit, and refuses a duration it would not wait', async () => {
    expect(validateFlow(parseFlow('sleep 1500\nsleep 250ms\nsleep 2s\nsleep 0.5s\nsleep 0'))).toEqual([]);
    expect(validateFlow(parseFlow('sleep 2\nsleep 2sec\nsleep\nsleep 1 s'))).toEqual([
      'line 1: sleep 2 is 2 milliseconds: write sleep 2s for seconds, or sleep 2ms if you mean it',
      'line 2: sleep <ms> | <n>ms | <n>s, not "2sec"',
      'line 3: sleep takes one duration: sleep 500, sleep 500ms or sleep 2s',
      'line 4: sleep takes one duration: sleep 500, sleep 500ms or sleep 2s',
    ]);
    // `sleep 0.2s` used to become Number("0.2s"), NaN, and a timeout of 0.
    const {host} = fakeHost([['Home']]);
    const t0 = Date.now();
    expect((await runFlow(host, 'sleep 0.2s')).ok).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
  });

  it('refuses gone after the selector, which would wait for a node named with it to show', () => {
    expect(validateFlow(parseFlow('wait gone id=sheet 5\nexpect gone id=sheet\nwait "Item gone"\nwait text=gone'))).toEqual([]);
    expect(validateFlow(parseFlow('wait id=sheet gone\nexpect id=sheet gone\nwait id=sheet gone 5'))).toEqual([
      'line 1: gone goes before the selector: wait gone id=sheet (a text that ends in "gone" is quoted: wait "… gone")',
      'line 2: gone goes before the selector: expect gone id=sheet (a text that ends in "gone" is quoted: expect "… gone")',
      'line 3: gone goes before the selector: wait gone id=sheet 5 (a text that ends in "gone" is quoted: wait "… gone")',
    ]);
  });

  it("swipes until a target in the finger's direction, as the MCP tool does, and refuses a swipe it does not know", async () => {
    const {host} = fakeHost([['Home']]);
    const calls: string[] = [];
    const ui = (await host.ui()) as unknown as Record<string, unknown>;
    ui.swipeUntil = async (dir: string, sel: string, max: number, within?: string) => void calls.push(`swipeUntil ${dir} ${sel} ${max} ${within ?? '-'}`);
    ui.swipe = async (spec: string, ms: number, o: {within?: string; hold?: number}) => (calls.push(`swipe ${spec} ${ms} ${o.within ?? '-'} ${o.hold ?? 0}`), {});
    host.shotFile = n => `/shots/${n}.jpg`;
    const r = await runFlow(host, 'swipe up until text="Row 40"\nswipe left in id=carousel until text=Card 8\nswipe up in id=list 500\nswipe 1,2,3,4 80 hold=900\nswipe down');
    expect(r).toMatchObject({ok: true, steps: 5});
    expect(calls).toEqual([
      'swipeUntil up text="Row 40" 25 -',
      'swipeUntil left text=Card 8 25 id=carousel',
      'swipe up 500 id=list 0',
      'swipe 1,2,3,4 80 - 900',
      'swipe down 300 - 0',
    ]);
    // Each of these used to swipe once with what it understood and pass.
    expect(validateFlow(parseFlow('swipe up fast\nswipe 1,2,3,4 until text=A\nswipe down until\nswipe sideways\nswipe up text=A until text=B'))).toEqual([
      expect.stringMatching(/^line 1: unexpected "fast": swipe up\|down/),
      expect.stringMatching(/^line 2: swipe … until takes a direction, not points/),
      expect.stringMatching(/^line 3: swipe down until needs a selector/),
      expect.stringMatching(/^line 4: swipe up\|down\|left\|right .*; not "sideways"$/),
      expect.stringMatching(/^line 5: unexpected "text=A" before until/),
    ]);
  });

  it('holds a long press for as long as the step says, and swipes across the element a step names', async () => {
    const {host} = fakeHost([['Home']]);
    const calls: unknown[] = [];
    const ui = (await host.ui()) as unknown as Record<string, unknown>;
    ui.press = async (...args: unknown[]) => (calls.push(args), {});
    ui.swipe = async (spec: string, ms: number, o: {on?: string}) => (calls.push([spec, ms, o.on]), {});
    const r = await runFlow(host, 'longpress id=mic hold=2500\nlongpress text=Two words\nswipe left on id=row 500');
    expect(r).toMatchObject({ok: true, steps: 3});
    expect(calls).toEqual([['id=mic', 'longpress', 2500], ['text=Two words', 'longpress', undefined], ['left', 500, 'id=row']]);
    expect(validateFlow(parseFlow('longpress hold=2500'))).toEqual([expect.stringMatching(/^line 1: longpress needs a selector/)]);
  });

  it('masks what a visual step names and refuses a token it does not know, with the word it meant', async () => {
    const {host} = fakeHost([['Home']]);
    const seen: unknown[] = [];
    const r = await runFlow({...host, visual: async (name, masks, of) => (seen.push({name, masks, of}), {status: 'match'})}, 'visual docked mask label="Talk" mask label="City map"\nvisual card of id=card mask id=clock');
    expect(r).toMatchObject({ok: true, steps: 2});
    expect(seen).toEqual([
      {name: 'docked', masks: ['label="Talk"', 'label="City map"'], of: undefined},
      {name: 'card', masks: ['id=clock'], of: 'id=card'},
    ]);
    // The CLI's --mask in a flow used to be dropped: the baseline stored no masks and the masked region was compared.
    expect(validateFlow(parseFlow('visual docked --mask label="Talk"\nvisual docked --mask=id=clock\nvisual docked masks id=clock\nvisual docked --update\nvisual docked mask\nvisual --mask id=x\nvisual docked of id=a of id=b\nvisual docked extra'))).toEqual([
      'line 1: visual: unknown "--mask" — did you mean `mask label="Talk"`? (visual <name> [of <selector>] [mask <selector>]…)',
      'line 2: visual: unknown "--mask=id=clock" — did you mean `mask id=clock`? (visual <name> [of <selector>] [mask <selector>]…)',
      'line 3: visual: unknown "masks" — did you mean `mask id=clock`? (visual <name> [of <selector>] [mask <selector>]…)',
      'line 4: visual: unknown "--update" (visual <name> [of <selector>] [mask <selector>]…)',
      expect.stringMatching(/^line 5: visual … mask needs a selector, like mask label="…"/),
      expect.stringMatching(/^line 6: visual needs a baseline name first: .*; not "--mask"$/),
      expect.stringMatching(/^line 7: visual takes one of <selector>, not two/),
      expect.stringMatching(/^line 8: visual: unknown "extra"/),
    ]);
    // The run refuses it before any step, naming the flow's file.
    const bad = await runFlow(host, 'expect text=Home\nvisual docked --mask label="Talk"', {}, 0, 0, 'flows/docked.flow');
    expect(bad).toMatchObject({ok: false, steps: 0, failed: {step: 'validate'}});
    expect(bad.failed?.error).toMatch(/^flows\/docked\.flow: line 2: visual: unknown "--mask" — did you mean `mask label="Talk"`\?/);
  });

  it('refuses a --option in any step, but not in text a step types, fills or looks for', () => {
    expect(validateFlow(parseFlow('wait id=home --timeout=5\npress --force id=ok\nretry 2 expect --soft text=A\nios: open --relaunch'))).toEqual([
      'line 1: wait: unknown option "--timeout=5" — flow steps take words, not --options (did you mean `timeout …`? see docs/flows.md)',
      'line 2: press: unknown option "--force" — flow steps take words, not --options (did you mean `force …`? see docs/flows.md)',
      'line 3: expect: unknown option "--soft" — flow steps take words, not --options (did you mean `soft …`? see docs/flows.md)',
      'line 4: open: unknown option "--relaunch" — flow steps take words, not --options (did you mean `relaunch …`? see docs/flows.md)',
    ]);
    expect(validateFlow(parseFlow('type --help\nfill id=q --verbose\ntool grep contains --x\nexpect said --ok\nretry 2 type --again\nswipe -1,2,3,4'))).toEqual([]);
  });

  it('takes values from the screen and from tools for the steps after them', async () => {
    const {host, calls} = fakeHost([['Order #1234 placed', 'Next', 'Say "hi"'], ['Home']]);
    const r = await runFlow(host, 'copy text~=/Order #(\\d+)/ as order\ncopy text~=Say as said\ntool sql query="${order}" as rows\nfill id=q "${said} ${rows}"\ngoto item id=${order}\npress text=Next');
    expect(r).toMatchObject({ok: true, steps: 6});
    expect(calls).toEqual(['fill id=q Say "hi" rows: 4', 'goto item {"id":"1234"}', 'press text=Next']);
    expect(r.notes).toContain('line 1: order = "1234"');
    // Used before the step that sets it: refused before the run starts.
    expect(() => parseFlow('goto item id=${order}\ncopy text=Order as order')).toThrow(/line 1: missing flow parameter/);
    expect(validateFlow(parseFlow('copy text=Order'))).toEqual(['line 1: copy <selector> as <name>']);
  });

  it('opens with launch arguments after the target, a link keeping its own =', async () => {
    const {host, calls} = fakeHost([['Home']]);
    const r = await runFlow(host, 'open! mode=test retries=3\nopen com.example.app debug=true\nopen "myapp://item?id=4"\nopen');
    expect(r).toMatchObject({ok: true});
    expect(calls).toEqual(['open ! {"mode":"test","retries":"3"}', 'open com.example.app {"debug":"true"}', 'open myapp://item?id=4', 'open ']);
    expect(intentExtras({onboarding: 'false', retries: '3', big: '9999999999', scale: '1.5', name: "O'Neil"})).toBe(
      "--ez 'onboarding' 'false' --ei 'retries' '3' --el 'big' '9999999999' --ef 'scale' '1.5' --es 'name' 'O'\\''Neil'",
    );
  });

  it('runs a step marked for a platform only there, and retries a step that failed', async () => {
    const {host, calls} = fakeHost([['Home']]);
    host.platform = async () => 'ios';
    let attempts = 0;
    host.tool = async () => ({code: ++attempts < 3 ? 1 : 0, output: 'busy'});
    const r = await runFlow(host, 'android: open com.example.app\nios: open myapp://home\napple: goto item id=1\nretry 3 tool seed\nios: retry 2 goto item id=2');
    expect(r).toMatchObject({ok: true, steps: 5});
    expect(calls).toEqual(['open myapp://home', 'goto item {"id":"1"}', 'goto item {"id":"2"}']);
    expect(r.notes).toContain('line 4 (tool seed): passed on attempt 3 of 3');
    attempts = -10;
    const failed = await runFlow(host, 'retry 2 tool seed');
    expect(failed.failed?.error).toMatch(/^failed 2 times, the last: tool seed exited 1/);
    expect(validateFlow(parseFlow('retry 1 tool seed\nretry 3 fly\nretry 2 retry 2 open'))).toEqual([
      'line 1: retry <2-10> <step>',
      expect.stringMatching(/^line 2: unknown step "fly"/),
      'line 3: retry takes one step, not another retry',
    ]);
  });

  it('runs steps in order and passes', async () => {
    const {host, calls} = fakeHost([['Welcome', 'Next'], ['Home']]);
    const r = await runFlow(host, 'open!\npress text=Next\nexpect text=Home\ntool sql query="abc" contains "rows: 3"\ngoto item id=7\ndevice tv-1');
    expect(r).toMatchObject({ok: true, steps: 6});
    expect(calls).toEqual(['open !', 'press text=Next', 'goto item {"id":"7"}', 'device tv-1']);
  });

  it("says where a flow's time went: each step, the device's settle phases and round trips, the rest by kind", async () => {
    const {host} = fakeHost([['Welcome', 'Next'], ['Home']]);
    const ui = (await host.ui()) as unknown as {spent: Spent; press: (s: string) => Promise<void>};
    ui.spent = {phases: {}, calls: {}};
    const press = ui.press;
    ui.press = async s => {
      await press(s);
      ui.spent.phases.follow = {n: 1, ms: 400};
      ui.spent.calls.tree = {n: 3, ms: 90};
    };
    const r = await runFlow(host, 'press text=Next\nsleep 30ms\nexpect text=Home');
    expect(r.ok).toBe(true);
    expect(r.timing?.totals).toMatchObject({follow: 400});
    expect(r.timing?.totals.sleep).toBeGreaterThanOrEqual(29);
    expect(r.timing?.calls).toEqual({tree: {n: 3, ms: 90}});
    expect(r.timing?.slowest[0]).toMatchObject({line: 2, step: 'sleep 30ms'});
    expect(r.timing?.steps[0]).toMatchObject({line: 1, step: 'press text=Next', phases: {follow: 400}, reads: 3, readMs: 90});
    expect(r.timing?.steps.map(s => s.line)).toEqual([1, 2, 3]);
    expect(fmtFlow(r)).toMatch(/\n {2}time: follow 0\.4s.*\n {2}slowest: line 2 /);
  });

  it('times a cold start up to the first check after it, and mentions JS errors of a passing flow', async () => {
    const {host} = fakeHost([['Home']]);
    host.open = async () => ({activityMs: 640, jsMs: 2900});
    host.jsErrors = async () => [{summary: 'boom (fatal)', lines: ['onPress  src/a.ts:3:4']}];
    const r = await runFlow(host, 'open!\nexpect gone text=Splash\nwait text=Home');
    expect(r.ok).toBe(true);
    expect(r.notes[0]).toMatch(/^cold start: activity 640 ms · JS running at 2\.9s · wait text=Home at /);
    expect(r.notes.slice(1)).toEqual(['! JS error: boom (fatal)', '    onPress  src/a.ts:3:4']);
  });

  it('names the times the app stalled, in a passing flow and in a failed one', async () => {
    const {host} = fakeHost([['Home']]);
    host.stalls = since => [{at: since + 3000, ms: 4200}];
    const said = expect.stringMatching(/^! the app stalled for 4\.2s, 3\.0s into the run \(load \d+ now\)$/);
    expect((await runFlow(host, 'expect text=Home')).notes).toEqual([said]);
    expect((await runFlow(host, 'expect text=Away')).notes).toEqual([said]);
  });

  it('fails a flow whose app crashed while its window stayed on screen, at the step that crashed it', async () => {
    const {host} = fakeHost([['Home', 'Crash'], ['Home', 'Crash']]);
    const ui = (await host.ui()) as unknown as {press: (s: string) => Promise<void>; crashesSince: () => Promise<unknown[]>};
    let crashedAt = 0;
    const press = ui.press;
    ui.press = async s => (await press(s), (crashedAt = Date.now()), await new Promise(r => setTimeout(r, 5)));
    ui.crashesSince = async () => (crashedAt ? [{at: crashedAt, kind: 'crash', summary: 'java.lang.IllegalStateException: boom', lines: []}] : []);
    const r = await runFlow(host, 'expect text=Home\npress text=Crash\nexpect text=Home');
    expect(r).toMatchObject({ok: false, steps: 1, failed: {line: 2, step: 'press text=Crash', error: expect.stringMatching(/^the app crashed at this step/)}});
    expect(r.failed?.crashes).toHaveLength(1);
  });

  it('watches optional presses in a row together: the longest wait, not the sum, passing the ones before a press', async () => {
    const {host, calls} = fakeHost([['Continue'], ['Allow'], ['Home']]);
    const t0 = Date.now();
    const r = await runFlow(host, 'press? text=Google 0.6\npress? text=Continue 0.6\npress? text=Later 0.6\npress? text=Allow 0.6\npress? text=Skip 0.6\npress? text=Never 0.6\nexpect text=Home');
    expect(r).toMatchObject({ok: true, steps: 7});
    expect(calls).toEqual(['press text=Continue', 'press text=Allow']);
    // Four targets that never show, 0.6 s each: one after another 2.4 s, together 0.6 s after the last press.
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.timing?.steps[0]).toMatchObject({line: 1, step: '6 press? steps at lines 1-6'});
  });

  it('passes an optional press whose target showed and was gone by the tap, alone or in a row', async () => {
    for (const flow of ['press? text=Send 0.6\nexpect text=Home', 'press? text=Send 0.6\npress? text=Later 0.6\nexpect text=Home']) {
      const {host, calls} = fakeHost([['Send'], ['Home']]);
      const ui = await host.ui();
      // The step before it sent the message: the button is in the snapshot the step saw, and gone when it taps.
      ui.press = async (sel: string) => {
        (await host.ui()).snapshot = async () => buildSnapshot(windows, [{p: -1, w: 1, c: 'TextView', b: [0, 0, 500, 80], t: 'Home', f: 'c'}]);
        throw new Error(`nothing matches "${sel}"`);
      };
      const r = await runFlow(host, flow);
      expect(r).toMatchObject({ok: true});
      expect(calls).toEqual([]);
    }
  });

  it('presses a point in a row of optional presses only in its turn, after the steps before it are pressed or out of time', async () => {
    const {host, calls} = fakeHost([['Loading'], ['Home']]);
    const t0 = Date.now();
    const r = await runFlow(host, 'press? text=Allow 0.6\npress? 20,440 0.6\nexpect text=Home');
    expect(r).toMatchObject({ok: true, steps: 3});
    expect(calls).toEqual(['press 20,440']);
    // Not at once, ahead of Allow: after Allow's 0.6 s ran out.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
  });

  it('sets a value from a tool step under a platform prefix or a retry, for the steps after it', async () => {
    const {host} = fakeHost([['Home']]);
    host.platform = async () => 'android';
    const r = await runFlow(host, 'android: tool sql query=ab as two\nretry 2 tool sql query=abc as three\nfill id=x "${two} ${three}"');
    expect(r).toMatchObject({ok: true, steps: 3});
    expect(r.notes).toEqual(expect.arrayContaining(['line 1: two = "rows: 2"', 'line 2: three = "rows: 3"']));
  });

  it('watches optional presses in a row for this platform only, with the values set before them', async () => {
    const {host, calls} = fakeHost([['Allow', 'rows: 2'], ['Home']]);
    host.platform = async () => 'android';
    const r = await runFlow(host, 'tool sql query=ab as n\nios: press? text=Allow 0.5\nandroid: press? text="${n}" 0.5\nexpect text=Home');
    expect(r).toMatchObject({ok: true, steps: 4});
    expect(calls).toEqual(['press text="rows: 2"']);
  });

  it('passes optional presses in a row that are all for another platform, with no time limit to fail', async () => {
    for (const flow of ['ios: press? text=Allow\nios: press? text=Later\nexpect text=Home', 'ios: press? text=Allow 2\nios: press? text=Later\nios: press? text=Skip 1\nexpect text=Home']) {
      const {host, calls} = fakeHost([['Home']]);
      host.platform = async () => 'android';
      // A device takes a while to read its screen; a step that needs none must not be held to a limit of 0 s.
      const ui = await host.ui();
      const snapshot = ui.snapshot.bind(ui);
      ui.snapshot = async () => (await new Promise(r => setTimeout(r, 20)), snapshot());
      const r = await runFlow(host, flow);
      expect(r.failed?.error).toBeUndefined();
      expect(r).toMatchObject({ok: true, steps: flow.split('\n').length});
      expect(calls).toEqual([]);
    }
  });

  it("keeps what a sub-flow noted, such as its screenshots", async () => {
    const {host} = fakeHost([['Home']]);
    host.loadFlow = () => 'screenshot home';
    const r = await runFlow(host, 'run shots\nexpect text=Home');
    expect(r).toMatchObject({ok: true});
    expect(r.notes).toContain('shots: screenshot: /shots/home.jpg');
  });

  it('presses an optional target when it shows and goes on when it does not', async () => {
    const {host, calls} = fakeHost([['Save Password?', 'Not Now'], ['Home']]);
    const r = await runFlow(host, 'press? text="Not Now" 1\npress? text=Later\nexpect text=Home');
    expect(r).toMatchObject({ok: true, steps: 3});
    expect(calls).toEqual(['press text="Not Now"']);
  });

  it('fails an optional press whose wait broke for another reason than the target not showing', async () => {
    const {host, calls} = fakeHost([['Home']]);
    const r = await runFlow(host, 'press? text=broken 1\nexpect text=Home');
    expect(r).toMatchObject({ok: false, failed: {line: 1, error: expect.stringMatching(/runner went away/)}});
    expect(calls).toEqual([]);
  });

  it('folds, rotates and re-windows the device as flow steps', async () => {
    const {host, calls} = fakeHost([['Home']]);
    const r = await runFlow(host, 'posture half\nrotate 90\nwindow freeform 0,0,800,600\nposture reset');
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['posture half', 'rotate 90', 'window freeform 0,0,800,600', 'posture reset']);
  });

  it('reads a quoted name in a step the way the window step does', async () => {
    const {host, calls} = fakeHost([['Home']]);
    host.state = async n => void calls.push(`state ${n}`);
    host.loadFlow = n => (calls.push(`run ${n}`), 'sleep 0');
    const r = await runFlow(host, 'device "iPhone 18 Pro"\nwindow "My Doc"\nstate \'signed in\'\nrun "sign-in"\nscreenshot "home page"');
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['device iPhone 18 Pro', 'window My Doc', 'state signed in', 'run sign-in']);
    expect(r.notes).toContain('screenshot: /shots/home page.jpg');
  });

  it('checks perf budgets over the window since a perf step', async () => {
    const {host, calls} = fakeHost([['Home']]);
    const ok = await runFlow(host, 'perf\npress text=Home\nexpect perf js<300 commits<=2 heap<2 allocated<=20');
    expect(ok.ok).toBe(true);
    expect(calls).toEqual(['perf reset', 'press text=Home', 'perf']);
    expect(ok.notes).toContain('perf: js 120ms ✓ < 300ms · commits 2 ✓ <= 2 · heap 1.5MB ✓ < 2MB · allocated 20MB ✓ <= 20MB');
    const over = await runFlow(host, 'perf\nexpect perf janky<5 js<1s renders:Row<=40 renders:Cell<1 mounts:Row<=1 mounts:Cell<1');
    expect(over.ok).toBe(false);
    expect(over.failed?.error).toMatch(/^over budget: janky 7\.5% ✗ < 5%; renders:Row 41 ✗ <= 40; mounts:Row 3 ✗ <= 1\nframes 100 · janky 7\.5%/);
  });

  it('suggests the step with the closest control when its selector matches nothing, and never runs it', async () => {
    const {host, calls} = fakeHost([['Welcome', 'Apply code']]);
    const r = await runFlow(host, 'expect text=Welcome\npress text="Apply"\nexpect text=Done');
    expect(r).toMatchObject({ok: false, steps: 1, failed: {line: 2, fix: 'line 2: press text="Apply code"'}});
    expect(calls).toEqual([]);
    // Two alike controls: no suggestion rather than a guess.
    const two = await runFlow(fakeHost([['Apply code', 'Apply coupon']]).host, 'press text=Apply');
    expect(two.failed?.fix).toBeUndefined();
    const none = await runFlow(fakeHost([['Welcome']]).host, 'press text=Checkout');
    expect(none.failed?.fix).toBeUndefined();
  });

  it('resumes a flow at a line and notes a press that changed nothing', async () => {
    const {host, calls} = fakeHost([['Welcome', 'Next'], ['Home']]);
    const r = await runFlow(host, 'open!\npress text=Next\n\nexpect text=Welcome', {}, 0, 3);
    expect(r).toMatchObject({ok: true, steps: 1});
    expect(calls).toEqual([]);
    expect((await runFlow(host, 'open', {}, 0, 9)).failed?.error).toBe('no step at or after line 9');
    const ui = await host.ui();
    host.ui = async () => ({...ui, press: async () => ({diff: {changed: false}, note: 'the tap closed the keyboard'})}) as unknown as DeviceUi;
    const quiet = await runFlow(host, 'press text=Home');
    expect(quiet.notes).toEqual(['line 1 (press text=Home): no change on screen — the tap closed the keyboard']);
  });

  it('rejects a budget it cannot read before running anything', async () => {
    const {host, calls} = fakeHost([['Home']]);
    const r = await runFlow(host, 'perf\nexpect perf speed<3');
    expect(r.ok).toBe(false);
    expect(r.failed?.error ?? '').toMatch(/unknown perf metric "speed"/);
    expect(calls).toEqual([]);
  });

  it('fails a budget on a metric this device cannot measure', async () => {
    const {host} = fakeHost([['Home']]);
    host.perf = async () => ({data: {memoryMb: 90, react: {react: false}}, text: 'memory 90 MB'});
    const r = await runFlow(host, 'perf\nexpect perf janky<5 memory<100');
    expect(r.failed?.error).toMatch(/janky: not measured here \(this device has no counter for it\)/);
  });

  it('rejects a mouse step without a target', async () => {
    const {host} = fakeHost([['Home']]);
    const r = await runFlow(host, 'mouse right');
    expect(r.failed?.error).toMatch(/mouse right\|hover <selector>/);
  });

  it('names the picture of a failure after its device, so runs on several devices keep their own', async () => {
    const {host} = fakeHost([['Welcome']]);
    const r = await runFlow({...host, deviceId: async () => 'web:chromium 1'}, 'press text=Missing');
    expect(r.failed?.screenshot).toBe('/shots/failed-web-chromium-1-line-1.jpg');
  });

  it('stops at the first failure with the line, the error and the screen', async () => {
    const {host} = fakeHost([['Welcome']]);
    const r = await runFlow(host, 'open\npress text=Missing\npress text=Welcome');
    expect(r.ok).toBe(false);
    expect(r.failed).toMatchObject({line: 2, step: 'press text=Missing', screenshot: '/shots/failed-line-2.jpg'});
    expect(r.failed?.error).toMatch(/nothing matches/);
    expect(r.failed?.screen?.[0]).toContain('Welcome');
  });
});

describe('a permission request over the app', () => {
  const perm: UiWindow[] = [{type: 'app', title: '', pkg: 'com.google.android.permissioncontroller'}];
  const dialog: UiNode[] = [
    {p: -1, w: 0, c: 'FrameLayout', b: [0, 0, 1080, 2400]},
    {p: 0, w: 0, c: 'TextView', b: [40, 900, 1040, 1000], t: 'Allow MyApp to send you notifications?', id: 'permission_message'},
    {p: 0, w: 0, c: 'Button', b: [40, 1100, 1040, 1200], t: 'Allow', id: 'permission_allow_button', f: 'c'},
  ];
  const snap = buildSnapshot(perm, dialog);

  it('names the system app whose screen it is, and the question', async () => {
    const {permissionPrompt} = await import('./ui/snapshot.ts');
    expect(snap.lines[0]).toBe('— com.google.android.permissioncontroller');
    expect(permissionPrompt(snap)).toBe('Allow MyApp to send you notifications?');
    expect(permissionPrompt(buildSnapshot(windows, nodes))).toBeUndefined();
  });

  it('says so when a selector finds nothing under it', () => {
    expect(() => resolveTarget(snap, 'id=home')).toThrow(/nothing matches "id=home" — a permission request is on top: "Allow MyApp/);
  });

  it("finds its Allow and Don't allow named in English when the device is in another language", () => {
    const ru = buildSnapshot(perm, [
      {p: -1, w: 0, c: 'FrameLayout', b: [0, 0, 1080, 2400]},
      {p: 0, w: 0, c: 'Button', b: [40, 1100, 1040, 1200], t: 'Разрешить', id: 'permission_allow_button', f: 'c'},
      {p: 0, w: 0, c: 'Button', b: [40, 1200, 1040, 1300], t: 'Запретить', id: 'permission_deny_button', f: 'c'},
    ]);
    expect(resolveTarget(ru, 'text="Allow"').node?.id).toBe('permission_allow_button');
    expect(resolveTarget(ru, 'text="Don’t allow"').node?.id).toBe('permission_deny_button');
  });

  it("finds the shell alert's button by its translation, and only in the alert", () => {
    const shell: UiWindow[] = [
      {type: 'app', title: '', pkg: 'com.example.app'},
      {type: 'app', title: '', pkg: 'com.apple.springboard'},
    ];
    const alert = buildSnapshot(shell, [
      {p: -1, w: 0, c: 'Button', b: [0, 0, 300, 100], t: 'Разрешить', f: 'c'},
      {p: -1, w: 1, c: 'Button', b: [0, 500, 150, 600], t: 'Не разрешать', f: 'c'},
      {p: -1, w: 1, c: 'Button', b: [150, 500, 300, 600], t: 'Разрешить', f: 'c'},
    ]);
    expect(resolveTarget(alert, 'text="Allow"').node?.b).toEqual([150, 500, 300, 600]);
    expect(resolveTarget(alert, 'label=Allow').node?.b).toEqual([150, 500, 300, 600]);
    expect(resolveTarget(alert, "text=\"Don't Allow\"").node?.t).toBe('Не разрешать');
    const app = buildSnapshot(shell.slice(0, 1), [{p: -1, w: 0, c: 'Button', b: [0, 0, 300, 100], t: 'Разрешить', f: 'c'}]);
    expect(() => resolveTarget(app, 'text=Allow')).toThrow(/nothing matches/);
    expect(() => resolveTarget(alert, 'text~=Allow')).toThrow(/nothing matches/);
  });
});

describe('set-of-marks', () => {
  it('draws the refs of nodes on the screen, not containers over half of it, clipped to the screen', async () => {
    const {buildSnapshot, marksFor} = await import('./ui/snapshot.ts');
    const snap = buildSnapshot([{type: 'app', pkg: 'com.example.app'}], [
      {p: -1, w: 0, c: 'android.widget.ScrollView', id: 'list', b: [0, 0, 1080, 2000], f: 's'},
      {p: 0, w: 0, c: 'android.widget.Button', t: 'Save', b: [40, 100, 400, 200], f: 'c'},
      {p: 0, w: 0, c: 'android.widget.Button', t: 'Below', b: [40, 1900, 400, 2100], f: 'c'},
    ], {height: 2000});
    const marks = marksFor(snap, 1080, 2000);
    expect(marks.map(m => m.t)).toEqual(['e2', 'e3']);
    expect(marks[1]!.b).toEqual([40, 1900, 400, 2000]);
  });
});

describe('visual diff', () => {
  it("says a node's size moved off its baseline's only past a tenth on a side", async () => {
    const {visualResize} = await import('./ui/device.ts');
    expect(visualResize({width: 100, height: 40}, {width: 105, height: 42})).toBeUndefined();
    expect(visualResize({width: 100, height: 40}, {width: 100, height: 60})).toBe('100×40 → 100×60');
  });

  it('matches the same grid and boxes the changed area in screen pixels', async () => {
    const {compareFingerprints} = await import('./ui/visual.ts');
    const grid = Array.from({length: 10 * 20}, () => 100);
    const base = {cols: 10, rows: 20, width: 1000, height: 2000, grid};
    expect(compareFingerprints(base, {...base, grid: [...grid]}).same).toBe(true);
    const changed = [...grid];
    for (const i of [33, 34, 43, 44]) changed[i] = 230;
    const d = compareFingerprints(base, {...base, grid: changed});
    expect(d.same).toBe(false);
    expect(d.regions).toEqual([[300, 300, 500, 500]]);
  });

  it('leaves a masked area out on both sides, so a baseline taken without the mask still matches', async () => {
    const {compareFingerprints} = await import('./ui/visual.ts');
    const grid = Array.from({length: 10 * 20}, () => 100);
    const base = {cols: 10, rows: 20, width: 1000, height: 2000, grid};
    // The device blanks the mask in the grid it takes now; the baseline still has the content there.
    const blanked = [...grid];
    for (const i of [33, 34, 43, 44]) blanked[i] = 0;
    expect(compareFingerprints(base, {...base, grid: blanked}).same).toBe(false);
    expect(compareFingerprints(base, {...base, grid: blanked}, [[300, 300, 500, 500]])).toMatchObject({same: true, score: 0, regions: []});
  });
});

describe('a window still moving when an action starts', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const at = (y: number): UiNode => ({p: -1, w: 0, c: 'Button', b: [240, y, 440, y + 100], id: 'greet', f: 'c'});

  it('is waited out before the target is looked up, so the tap goes where the window ends up', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let y = 284; // a freeform window sliding in: its nodes are where it is on the way
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows: app, nodes: [at(y)]};
        if (cmd === 'info') return {width: 3840, height: 2160};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never, {beforePointer: async () => void (y = 0)});
    await ui.press('id=greet');
    expect(taps).toEqual(['340,50']);
  });
});

describe('scroll until a target shows', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];

  it('returns once a flung list has stopped, with the target where it comes to rest', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // After the swipe the list glides on: 300 px further at every look, the target in view from the first one,
    // until it rests at 800. A text-only comparison takes the first look for the settled screen.
    let looks = -1;
    const row = (y: number): UiNode => ({p: -1, w: 0, c: 'Button', b: [0, y, 1080, y + 120], t: 'Row 20', f: 'c'});
    const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 1080, 2400], f: 's'};
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'swipe') looks = 0;
        if (cmd === 'tree') {
          if (looks < 0) return {windows: app, nodes: [list]};
          const y = Math.max(800, 2000 - 300 * looks++);
          return {windows: app, nodes: [list, {...row(y), p: 0}]};
        }
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.scrollUntil('down', 'text=Row 20');
    const snap = ui.last!;
    expect(snap.nodes.find(n => n.t === 'Row 20')?.b[1]).toBe(800);
  });

  it('goes on inside one text taller than the list, which looks the same after each swipe', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const run = async (text: UiNode) => {
      let swipes = 0;
      const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 1080, 2400], f: 's'};
      const runner = {
        call: async (cmd: string) => {
          if (cmd === 'swipe') swipes++;
          if (cmd === 'tree') return {windows: app, nodes: swipes < 4 ? [list, text] : [list, text, {p: 0, w: 0, c: 'Button', b: [0, 1800, 1080, 1920], t: 'Send', f: 'c'}]};
          if (cmd === 'info') return {width: 1080, height: 2400};
          return {idle: true};
        },
        stop: async () => undefined,
      };
      await new DeviceUi(runner as never).scrollUntil('down', 'text=Send');
      return swipes;
    };
    expect(await run({p: 0, w: 0, c: 'EditText', b: [0, 0, 1080, 2400], t: 'a long text', f: 'c'})).toBe(4);
    // A text that ends in sight: the content has stopped.
    await expect(run({p: 0, w: 0, c: 'Text', b: [0, 0, 1080, 900], t: 'a short text'})).rejects.toThrow(/never appeared/);
  });

  it('with the probe in the app, waits for the app to say the list stopped, not for the runner', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // The list glides on until the app says it is still; its tree shows the resting place a read after that.
    let gliding = false;
    let reads = 0;
    const idles: unknown[] = [];
    const row = (y: number): UiNode => ({p: 0, w: 0, c: 'Button', b: [0, y, 1080, y + 120], t: 'Row 20', f: 'c'});
    const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 1080, 2400], f: 's'};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'swipe') gliding = true;
        if (cmd === 'idle') idles.push(args);
        if (cmd === 'tree') return {windows: app, nodes: gliding ? [list] : [list, row(reads++ === 0 ? 1200 : 800)]};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never, {
      appQuiet: async quietMs => {
        await new Promise(r => setTimeout(r, quietMs));
        const busy = gliding;
        gliding = false;
        return {idle: true, busy};
      },
    });
    await ui.scrollUntil('down', 'text=Row 20');
    expect(idles).toEqual([]);
    expect(ui.last!.nodes.find(n => n.t === 'Row 20')?.b[1]).toBe(800);
  });
});

describe('a target under an iOS permission request', () => {
  it('is refused with the request named, not tapped around the alert, which takes every touch', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const windows: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: '', pkg: 'com.apple.springboard'}];
    const nodes: UiNode[] = [
      {p: -1, w: 0, c: 'Button', b: [0, 300, 400, 400], id: 'next', t: 'Next', f: 'c'},
      {p: -1, w: 1, c: 'StaticText', b: [40, 320, 360, 360], t: '“MyApp” Would Like to Send You Notifications'},
      {p: -1, w: 1, c: 'Button', b: [40, 380, 200, 420], t: 'Allow', f: 'c'},
    ];
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows, nodes};
        if (cmd === 'info') return {width: 400, height: 800};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await expect(ui.press('id=next')).rejects.toThrow(/under a system alert: "“MyApp” Would Like to Send You Notifications"/);
    expect(taps).toEqual([]);
  });

  it('is left alone by a press that finds nothing: no swipe looks for the target under it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const windows: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: '', pkg: 'com.apple.springboard'}];
    const nodes: UiNode[] = [
      {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 800], f: 's'},
      {p: -1, w: 1, c: 'StaticText', b: [40, 320, 360, 360], t: '“MyApp” Would Like to Access the Camera'},
      {p: -1, w: 1, c: 'Button', b: [40, 380, 200, 420], t: 'Allow', f: 'c'},
    ];
    const sent: string[] = [];
    const runner = {
      call: async (cmd: string) => {
        sent.push(cmd);
        return cmd === 'tree' ? {windows, nodes} : cmd === 'info' ? {width: 400, height: 800} : {idle: true};
      },
      stop: async () => undefined,
    };
    await expect(new DeviceUi(runner as never).press('text=Deny')).rejects.toThrow(/a system alert is on top: "“MyApp” Would Like to Access the Camera"/);
    expect(sent).not.toContain('swipe');
    expect(sent).not.toContain('tap');
  });

  it('is named when a wait for the app under it times out', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const windows: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: '', pkg: 'com.apple.springboard'}];
    // Under the alert the runner reads only the shell: the app's nodes are not in the tree.
    const nodes: UiNode[] = [
      {p: -1, w: 1, c: 'StaticText', b: [40, 320, 360, 360], t: '“MyApp” Would Like to Send You Notifications'},
      {p: -1, w: 1, c: 'Button', b: [40, 380, 200, 420], t: 'Allow', f: 'c'},
    ];
    const runner = {
      call: async (cmd: string) => (cmd === 'tree' ? {windows, nodes} : cmd === 'info' ? {width: 400, height: 800} : {idle: true}),
      stop: async () => undefined,
    };
    await expect(new DeviceUi(runner as never).wait('id=sign-in', {timeoutMs: 300})).rejects.toThrow(/a permission request is on top: "“MyApp” Would Like to Send You Notifications"/);
  });
});

describe('an app that turns the interface by itself', () => {
  // An iOS runner says the shape of the app's frame; on Android its content tells.
  it.each(['ios', 'android'])('is pressed anywhere on the screen as it now is, and in the shape it had once it turns back (%s)', async platform => {
    const {DeviceUi} = await import('./ui/device.ts');
    // An app that allows landscape only, on a phone held upright: nobody called rotate, so nothing but the tree tells.
    let wide = false;
    let measured = 0;
    const taps: unknown[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'info') {
          measured++;
          return wide ? {width: 844, height: 390} : {width: 390, height: 844};
        }
        if (cmd === 'tap') taps.push([args.x, args.y]);
        const b: [number, number, number, number] = wide ? [700, 300, 800, 340] : [100, 700, 200, 740];
        const content = {p: -1, w: 0, c: 'View', b: wide ? [0, 0, 844, 390] : [0, 0, 390, 844], id: 'content'};
        const play = {p: -1, w: 0, c: 'Button', b, id: 'play', t: 'Play', f: 'c'};
        const tree = {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [content, play]};
        return cmd === 'tree' ? (platform === 'ios' ? {...tree, wide} : tree) : {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.press('id=play');
    expect(measured).toBe(1);
    wide = true;
    await ui.press('id=play');
    wide = false;
    await ui.press('id=play');
    expect(taps).toEqual([[150, 720], [750, 320], [150, 720]]);
    expect(measured).toBe(3);
  });
});

describe('a target in an app that never stops animating', () => {
  it('is told standing still by its own frame, not waited on for the whole time a moving one gets', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    // A spinner elsewhere on the screen keeps the probe saying the app moves; the button itself stands still.
    const nodes: UiNode[] = [{p: -1, w: 0, c: 'Button', b: [0, 100, 1080, 220], id: 'save', t: 'Save', f: 'c'}];
    let tappedAt = 0;
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tap' && !tappedAt) tappedAt = Date.now();
        if (cmd === 'tree') return {windows: app, nodes};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never, {
      appQuiet: async (_quietMs, timeoutMs) => {
        await new Promise(r => setTimeout(r, timeoutMs));
        return {idle: false, busy: true};
      },
    });
    const t0 = Date.now();
    const r = await ui.press('id=save');
    expect(r.note ?? '').not.toMatch(/still moving/);
    expect(tappedAt - t0).toBeLessThan(900);
  });
});

describe('actions at once on one device', () => {
  it('run one after another, each with its own step', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const nodes: UiNode[] = [
      {p: -1, w: 0, c: 'Button', b: [0, 100, 1080, 220], id: 'save', t: 'Save', f: 'c'},
      {p: -1, w: 0, c: 'Button', b: [0, 400, 1080, 520], id: 'next', t: 'Next', f: 'c'},
    ];
    const log: string[] = [];
    const runner = {
      call: async (cmd: string, args: {x?: number; y?: number}) => {
        if (cmd === 'tree') return {windows: app, nodes};
        if (cmd === 'info') return {width: 1080, height: 2400};
        if (cmd === 'tap') {
          log.push(`down ${args.y}`);
          await new Promise(r => setTimeout(r, 40));
          log.push(`up ${args.y}`);
        }
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    const [a, b] = await Promise.all([ui.press('text=Save'), ui.press('text=Next')]);
    expect(log).toEqual(['down 160', 'up 160', 'down 460', 'up 460']);
    expect([a.step, b.step]).toEqual(['press id=save', 'press id=next']);
  });
});

describe('a scroll after a press', () => {
  it("answers with its own step, not the one the press before it chose", async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const save: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 100, 1080, 220], id: 'save', t: 'Save', f: 'c'};
    const row: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 800, 1080, 920], t: 'Row 20', f: 'c'};
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tree') return {windows: app, nodes: [save, row]};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    const pressed = await ui.press('text=Save');
    expect(pressed.step).toBe('press id=save');
    const scrolled = await ui.scrollUntil('down', 'text=Row 20');
    expect(scrolled.step).toBeUndefined();
  });
});

describe('the direction of a swipe', () => {
  // A list taller than the screen: each finger swipe up moves it up by 600 px (shows what is below).
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const phone = () => {
    let offset = 0;
    const fingers: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'swipe') {
          const up = (args.y1 as number) > (args.y2 as number);
          fingers.push(up ? 'up' : 'down');
          offset = Math.max(0, offset + (up ? 600 : -600));
        }
        if (cmd === 'tree') {
          const rows = Array.from({length: 40}, (_, i): UiNode => ({p: 0, w: 0, c: 'TextView', b: [0, i * 200 - offset, 1080, i * 200 - offset + 150], t: `Row ${i}`}));
          return {windows: app, nodes: [{p: -1, w: 0, c: 'ScrollView', b: [0, 0, 1080, 2400], f: 's'}, ...rows.filter(r => r.b[1] >= 0 && r.b[3] <= 2400)]};
        }
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, fingers};
  };

  it("is the finger's for swipe with or without until, and the content's for scroll", async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const a = phone();
    await new DeviceUi(a.runner as never).swipe('up');
    const b = phone();
    await new DeviceUi(b.runner as never).swipeUntil('up', 'text=Row 30');
    const c = phone();
    await new DeviceUi(c.runner as never).scrollUntil('down', 'text=Row 30');
    expect(a.fingers).toEqual(['up']);
    expect(b.fingers.length).toBeGreaterThan(0);
    expect(new Set(b.fingers)).toEqual(new Set(['up']));
    expect(c.fingers).toEqual(b.fingers);
    await expect(new DeviceUi(phone().runner as never).swipeUntil('down', 'text=Row 30')).rejects.toThrow(/scrolled up \(the finger swiping down\) but "text=Row 30" never appeared/);
    await expect(new DeviceUi(phone().runner as never).scrollUntil('sideways', 'text=Row 30')).rejects.toThrow(/scroll up\|down\|left\|right until/);
  });

  it('goes the same way from the MCP tool: swipe with until is a finger swipe, not a scroll', async () => {
    const {registerTools} = await import('./mcp/server.ts');
    type Handler = (a: Record<string, unknown>) => Promise<unknown>;
    const tools = new Map<string, Handler>();
    const sent: [string, Record<string, unknown>][] = [];
    registerTools({registerTool: (name, _def, handler) => tools.set(name, handler as Handler)}, {} as never, async () => ({call: async (m: string, p: Record<string, unknown>) => void sent.push([m, p])}));
    await tools.get('swipe')!({direction: 'up', until: 'text=Row 30'});
    await tools.get('swipe')!({direction: 'up'});
    expect(sent.map(([m, p]) => `${m} ${p.direction} ${p.until ?? '-'}`)).toEqual(['swipe up text=Row 30', 'swipe up -']);
  });
});

describe('a tap at a point', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const play: UiNode = {p: -1, w: 0, c: 'Button', b: [100, 100, 200, 200], t: 'Play', f: 'c'};
  const runnerWith = (shot?: {width: number; height: number}) => ({
    call: async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'tree') return {windows: app, nodes: [play]};
      if (cmd === 'info') return {width: 384, height: 384};
      if (cmd === 'screenshot') return {jpeg: '', width: Math.round(384 * (args.scale as number)), height: Math.round(384 * (args.scale as number)), ...shot};
      return {idle: true};
    },
    stop: async () => undefined,
  });

  it('names what it hit, or says that it hit no element or was off the screen', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const ui = new DeviceUi(runnerWith() as never);
    expect((await ui.press('150,150')).note).toMatch(/hit @e\d+ .*Play/);
    expect((await ui.press('30,30')).note).toMatch(/^no control at 30,30: the tap hit no element \(the screen is 384×384 in press coordinates/);
    expect((await ui.press('500,20')).note).toMatch(/^500,20 is off the screen/);
  });

  it('a screenshot says how its image maps to press coordinates, and a watch screen is not downscaled', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {formatResult} = await import('./format.ts');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pitbox-shot-')), 'w.jpg');
    const ui = new DeviceUi(runnerWith() as never);
    const full = await ui.screenshot(file);
    expect(full).toMatchObject({width: 384, screen: {width: 384, height: 384}, toScreen: 1});
    expect(formatResult('uiShot', full)).toMatch(/press takes x,y as on the image \(384×384\)/);
    const small = await ui.screenshot(file, 0.4);
    expect(small.width).toBe(154);
    expect(formatResult('uiShot', small)).toMatch(/press takes x,y on the 384×384 screen: image x,y × 2\.494/);
    fs.rmSync(path.dirname(file), {recursive: true});
  });

  it('takes a watch for a small, nearly square screen, not a phone measured in points', async () => {
    const {watchScreen} = await import('./ui/device.ts');
    expect(watchScreen({width: 454, height: 454})).toBe(true);
    expect(watchScreen({width: 205, height: 251})).toBe(true);
    expect(watchScreen({width: 390, height: 844})).toBe(false);
    expect(watchScreen({width: 1080, height: 2424})).toBe(false);
  });
});

describe('a link into the app', () => {
  it('goes even when the screen cannot be read before it, and waits for what it shows', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    let opened = false;
    let failed = 0;
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tree') {
          // XCUITest's answer to the first query after the app it last saw was uninstalled.
          if (!opened) {
            failed++;
            throw new Error('Lost connection to the application (pid 4242).');
          }
          return {windows: app, nodes: [{p: -1, w: 0, c: 'Button', b: [0, 0, 100, 100], t: 'Step', f: 'c'}]};
        }
        if (cmd === 'info') return {width: 384, height: 384};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    expect(await ui.afterLink(async () => ((opened = true), 'myapp://start/a'), 0)).toBe('myapp://start/a');
    expect(failed).toBe(1);
    expect(ui.last?.nodes.some(n => n.t === 'Step')).toBe(true);
  });
});

describe('a target with something drawn over its centre', () => {
  // A floating button with elevation: earlier in the tree, painted last.
  const fab: UiNode = {p: -1, w: 0, c: 'ImageView', b: [940, 140, 1080, 280], d: 'Tools', z: 2};
  const profile: UiNode = {p: -1, w: 0, c: 'ViewGroup', b: [900, 100, 1060, 260], id: 'profile', f: 'c', z: 1};
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];

  it('is tapped where the screen shows it, and the answer says what covered it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows: app, nodes: [fab, profile]};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).press('id=profile');
    const [x, y] = taps[0]!.split(',').map(Number) as [number, number];
    expect(x < 940 || y < 140).toBe(true);
    expect(x >= 900 && x < 1060 && y >= 100 && y < 260).toBe(true);
    expect(r.note).toMatch(/^tapped \d+,\d+: the centre is under @e1 .*Tools/);
  });

  it('is tapped where the screen shows it by fill too, not under the button over its centre', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const field: UiNode = {...profile, c: 'EditText', id: 'name', f: 'ce'};
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows: app, nodes: [fab, field]};
        if (cmd === 'info') return {width: 1080, height: 2400};
        if (cmd === 'text') return {set: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill('id=name', 'Ada');
    const [x, y] = taps[0]!.split(',').map(Number) as [number, number];
    expect(x < 940 || y < 140).toBe(true);
    expect(x >= 900 && x < 1060 && y >= 100 && y < 260).toBe(true);
  });

  it('is the switch of a row-wide switch, away from its label, which takes no tap', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    const windows: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const row: UiNode = {p: -1, w: 0, c: 'Switch', b: [36, 131, 354, 159], t: 'Bold Text', id: 'bold', f: 'cx'};
    const label: UiNode = {p: 0, w: 0, c: 'Button', b: [36, 135, 107, 155], t: 'Bold Text', id: 'bold', f: 'c'};
    expect(tapPoint(buildSnapshot(windows, [row, label]), 0)).toEqual({x: 328, y: 145});
    // Right to left: the label on the right, the switch on the left.
    expect(tapPoint(buildSnapshot(windows, [row, {...label, b: [283, 135, 354, 155]}]), 0)).toEqual({x: 62, y: 145});
    expect(tapPoint(buildSnapshot(windows, [row]), 0)).toEqual({x: 328, y: 145});
    // A switch of its own size, and a row that is not a switch, are tapped in the centre.
    expect(tapPoint(buildSnapshot(windows, [{...row, b: [300, 131, 351, 162]}]), 0)).toEqual({x: 326, y: 147});
    expect(tapPoint(buildSnapshot(windows, [{...row, c: 'Cell'}]), 0)).toEqual({x: 195, y: 145});
  });

  it('is a field wrapper by fill: the one field inside it is tapped and takes the text', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const row: UiNode = {c: 'View', id: 'email', b: [0, 100, 400, 300], p: -1, w: 0};
    const label: UiNode = {c: 'Text', t: 'E-mail', b: [0, 100, 400, 150], p: 0, w: 0};
    const input: UiNode = {c: 'TextField', id: 'email-input', f: 'ce', b: [0, 200, 400, 300], p: 0, w: 0};
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows: app, nodes: [row, label, input]};
        if (cmd === 'info') return {width: 1080, height: 2400};
        // Typed only into the field it is pointed at: with nothing focused, text without bounds goes nowhere.
        if (cmd === 'text') return {set: !!args.bounds};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill('id=email', 'a@example.test');
    expect(taps[0]).toBe('200,250');
  });

  it('finds a text in a container whose children are listed beside it, as an apple runner lists them', () => {
    const snap = buildSnapshot([{type: 'app', title: '', pkg: 'com.example.app'}], [
      {p: -1, w: 0, c: 'Button', b: [0, 100, 400, 180], f: 'c', id: 'row', t: 'Bob'},
      {p: -1, w: 0, c: 'View', b: [0, 700, 400, 760], id: 'picker'},
      {p: -1, w: 0, c: 'Button', b: [0, 705, 400, 755], f: 'c', id: 'option', t: 'Bob'},
    ]);
    expect(resolveTarget(snap, 'text=Bob in id=picker').index).toBe(2);
    expect(() => resolveTarget(snap, 'id=row in id=picker')).toThrow(/none in id=picker/);
    // One node that reads its children's words itself.
    expect(resolveTarget(snap, 'text~=Bo in id=option').index).toBe(2);
  });

  it('is a field wrapper by fill also when an Apple runner lists the field beside it, inside its frame', async () => {
    const {fieldOf} = await import('./ui/snapshot.ts');
    const form: UiNode = {c: 'Other', b: [0, 0, 400, 800], p: -1, w: 0};
    const row: UiNode = {c: 'Other', id: 'email', b: [0, 100, 400, 300], p: 0, w: 0};
    const label: UiNode = {c: 'StaticText', t: 'E-mail', b: [0, 100, 400, 150], p: 0, w: 0};
    const input: UiNode = {c: 'TextField', id: 'email-input', f: 'e', b: [0, 200, 400, 300], p: 0, w: 0};
    const other: UiNode = {c: 'TextField', id: 'password-input', f: 'e', b: [0, 400, 400, 500], p: 0, w: 0};
    const snap = {windows: app, nodes: [form, row, label, input, other], lines: [], refs: new Map(), refOf: new Map()} as never;
    expect(fieldOf(snap, {node: row, index: 1, x: 200, y: 200}).index).toBe(3);
    // A wrapper of two fields is no single field: the target stays.
    expect(fieldOf(snap, {node: form, index: 0, x: 200, y: 400}).index).toBe(0);
  });

  it('is not covered in an iOS shell alert, which the runner lists after the app but which is on top', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    const windows: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: 'Allow?', pkg: 'com.apple.springboard'}];
    const list: UiNode = {p: -1, w: 0, c: 'List', b: [0, 0, 1000, 2000], f: 'cs', d: 'Popular'};
    const allow: UiNode = {p: -1, w: 1, c: 'Button', b: [500, 900, 800, 1000], t: 'Allow', f: 'c'};
    const behind: UiNode = {p: -1, w: 0, c: 'Button', b: [500, 900, 800, 1000], id: 'start', f: 'c'};
    expect(tapPoint(buildSnapshot(windows, [list, allow]), 1)).toEqual({x: 650, y: 950});
    expect(tapPoint(buildSnapshot(windows, [behind, allow]), 0).coveredBy).toMatch(/Allow/);
  });

  it('presses what a popover holds, in another process too, over the region that dismisses it', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    const windows = [
      {pkg: 'app', type: 'app' as const, layer: 0, focused: true},
      {pkg: 'com.apple.mobileslideshow.photospicker', type: 'app' as const, layer: 0, focused: false},
    ];
    const region = {p: -1, w: 0, c: 'Other', d: 'dismiss popup', id: 'PopoverDismissRegion', b: [-1032, -1376, 2064, 2752] as [number, number, number, number], f: 'c'};
    const photo = {p: -1, w: 1, c: 'Image', d: 'Photo', b: [400, 500, 500, 600] as [number, number, number, number], f: 'c'};
    expect(tapPoint(buildSnapshot(windows, [region, photo]), 1)).toEqual({x: 450, y: 550});
  });

  it('is tapped in the centre when what overlaps it is painted below, or is its own child', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    expect(tapPoint(buildSnapshot(app, [{...fab, z: 0}, profile]), 1)).toEqual({x: 980, y: 180});
    const child: UiNode = {p: 0, w: 0, c: 'ImageView', b: [940, 140, 1000, 200], d: 'icon', z: 2};
    expect(tapPoint(buildSnapshot(app, [{...profile, p: -1}, child]), 0)).toEqual({x: 980, y: 180});
  });

  // A header above a list, siblings, the list painted after the header. Android reports a row of an inverted list
  // (scaleY -1) scrolled partly out of its top with bounds that run up past the list into the header, though the
  // list clips it there.
  const androidRunner = (nodes: UiNode[], windows: UiWindow[] = app) => {
    const taps: string[] = [];
    return {
      taps,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows, nodes};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };
  const chip: UiNode = {p: -1, w: 0, c: 'ViewGroup', b: [880, 120, 1040, 220], id: 'coins', d: '42 coins', f: 'c', z: 0};
  const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 300, 1080, 2200], f: 's', z: 1};
  const bubble: UiNode = {p: 1, w: 0, c: 'ViewGroup', b: [0, 40, 1080, 700], id: 'bubble-7', d: 'Hello there', f: 'c', z: 2};

  it('is pressed in a header over which a list reports a row it clips, scrolled out of its top', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {tapPoint} = await import('./ui/snapshot.ts');
    expect(tapPoint(buildSnapshot(app, [chip, list, bubble]), 0)).toEqual({x: 960, y: 170});
    const r = androidRunner([chip, list, bubble]);
    const res = await new DeviceUi(r as never).press('id=coins');
    expect(r.taps).toEqual(['960,170']);
    expect(res.note ?? '').not.toMatch(/under/);
  });

  it('is still covered by such a row where the list shows it', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    const inList: UiNode = {p: 1, w: 0, c: 'ViewGroup', b: [880, 400, 1040, 500], id: 'pin', f: 'c', z: 2};
    expect(tapPoint(buildSnapshot(app, [chip, list, {...bubble, z: 3}, inList]), 3).coveredBy).toMatch(/bubble-7|Hello/);
  });

  it('is still refused under a dialog drawn over it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const windows: UiWindow[] = [{type: 'app', title: 'Delete?', pkg: 'com.example.app'}, ...app];
    const ok: UiNode = {p: -1, w: 0, c: 'Button', b: [700, 60, 1080, 280], t: 'OK', f: 'c'};
    const r = androidRunner([ok, {...chip, w: 1}, {...list, w: 1, p: -1}], windows);
    await expect(new DeviceUi(r as never).press('id=coins')).rejects.toThrow(/"id=coins" is under .*OK.*: a tap there would press it instead/);
    expect(r.taps).toEqual([]);
  });
});

describe('a target under a control listed after it, in a tree with no painting order (an Apple runner)', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 800], f: 's'};
  const tab: UiNode = {p: -1, w: 0, c: 'Button', b: [100, 720, 300, 800], t: 'Calls', f: 'c'};
  const save = (top: number): UiNode => ({p: 0, w: 0, c: 'Button', b: [120, top, 280, top + 60], t: 'Save', f: 'c'});

  it('counts as covered by the later control, and not by a later label or scroller', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    expect(tapPoint(buildSnapshot(app, [list, save(730), tab]), 1).coveredBy).toMatch(/Calls/);
    expect(tapPoint(buildSnapshot(app, [list, save(730), {...tab, f: undefined}]), 1).coveredBy).toBeUndefined();
    expect(tapPoint(buildSnapshot(app, [list, save(400), tab]), 1)).toEqual({x: 200, y: 430});
  });

  it('is only a guess there; a cover by painting order is not', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    expect(tapPoint(buildSnapshot(app, [list, save(730), tab]), 1).guess).toBe(true);
    const painted: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    expect(tapPoint(buildSnapshot(painted, [{...list, z: 0}, {...save(730), z: 1}, {...tab, z: 2}]), 1)).toMatchObject({coveredBy: expect.stringMatching(/Calls/)});
    expect(tapPoint(buildSnapshot(painted, [{...list, z: 0}, {...save(730), z: 1}, {...tab, z: 2}]), 1).guess).toBeUndefined();
  });

  const runner = (scrolls: boolean, z = false) => {
    const calls: string[] = [];
    let top = 730;
    // With z: the tree of a runner that knows the painting order (Android), the tab bar painted over the list.
    const painted = (nodes: UiNode[]) => (z ? nodes.map((n, i) => ({...n, z: i})) : nodes);
    return {
      calls,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' || cmd === 'swipe') calls.push(`${cmd} ${args.x ?? args.x1},${args.y ?? args.y1}${cmd === 'swipe' ? `→${args.y2}` : ''}`);
        if (cmd === 'swipe' && scrolls) top -= Number(args.y1) - Number(args.y2);
        if (cmd === 'tree') return {windows: app, nodes: painted(scrolls ? [list, save(top), tab] : [{...list, f: undefined}, {...save(top), p: -1}, tab])};
        if (cmd === 'info') return {width: 400, height: 800};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };

  it('is scrolled out from under it in its scroller, then pressed, and the answer says so', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = runner(true);
    const res = await new DeviceUi(r as never).press('text=Save');
    expect(r.calls[0]).toMatch(/^swipe 200,710→/);
    expect(r.calls.at(-1)).toMatch(/^tap 200,\d+$/);
    const y = Number(r.calls.at(-1)!.split(',')[1]);
    expect(y).toBeLessThan(720);
    expect(res.note).toMatch(/scrolled the target out from under .*Calls/);
  });

  it('is refused, not pressed through, when no scroller holds it and the painting order says it is covered', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = runner(false, true);
    await expect(new DeviceUi(r as never).press('text=Save')).rejects.toThrow(/"text=Save" is under .*Calls.*: a tap there would press it instead\nhint: scroll/);
    expect(r.calls).toEqual([]);
  });

  it('is tapped with a note when only the tree\'s order says it is covered', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = runner(false);
    const res = await new DeviceUi(r as never).press('text=Save');
    expect(r.calls).toEqual(['tap 200,760']);
    expect(res.note).toMatch(/may be under .*Calls.*a guess/);
  });

  // A native floating tab bar, listed after the screen's content as UIKit lists it: its tabs are drawn over the content.
  const tabBar = (nodes: UiNode[]): UiNode[] => {
    const at = nodes.length;
    return [...nodes, {p: -1, w: 0, c: 'TabBar', b: [20, 700, 380, 790]}, {p: at, w: 0, c: 'Button', b: [20, 700, 200, 790], t: 'Cases', f: 'c'}, {p: at, w: 0, c: 'Button', b: [200, 700, 380, 790], t: 'Settings', f: 'c'}];
  };
  const tabRunner = (nodes: () => UiNode[], onSwipe?: (dy: number) => void) => {
    const calls: string[] = [];
    return {
      calls,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' || cmd === 'swipe') calls.push(`${cmd} ${args.x ?? args.x1},${args.y ?? args.y1}${cmd === 'swipe' ? `→${args.y2}` : ''}`);
        if (cmd === 'swipe') onSwipe?.(Number(args.y1) - Number(args.y2));
        if (cmd === 'tree') return {windows: app, nodes: nodes()};
        if (cmd === 'info') return {width: 400, height: 800, platform: 'ios'};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };

  it('is pressed under a hidden toolbar that reports a frame over the whole screen', async () => {
    // The keyboard's toolbar while no keyboard shows: listed after the content, its frame the screen, nothing drawn.
    const {tapPoint} = await import('./ui/snapshot.ts');
    const submit: UiNode = {p: -1, w: 0, c: 'Button', b: [20, 440, 380, 500], id: 'submit', t: 'Sign in', f: 'c'};
    const at = tapPoint(buildSnapshot(app, [submit, {p: -1, w: 0, c: 'Toolbar', b: [0, 0, 400, 800]}]), 0);
    expect(at.coveredBy).toBeUndefined();
    expect(at).toMatchObject({x: 200, y: 470});
  });

  it("is refused under a native tab bar's tab, never pressed through to the tab", async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const open: UiNode = {p: -1, w: 0, c: 'Button', b: [60, 720, 160, 770], id: 'sheet-open', t: 'Open', f: 'c'};
    const {tapPoint} = await import('./ui/snapshot.ts');
    const at = tapPoint(buildSnapshot(app, tabBar([open])), 0);
    expect(at.coveredBy).toMatch(/Cases/);
    expect(at.guess).toBeUndefined();
    const r = tabRunner(() => tabBar([open]));
    await expect(new DeviceUi(r as never).press('id=sheet-open')).rejects.toThrow(/"id=sheet-open" is under .*Cases.*: a tap there would press it instead/);
    expect(r.calls).toEqual([]);
  });

  it('is scrolled out from under a native tab bar in its list, then pressed', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let top = 730;
    const r = tabRunner(() => tabBar([list, {...save(top), p: 0}]), dy => (top -= dy));
    const res = await new DeviceUi(r as never).press('text=Save');
    expect(r.calls[0]).toMatch(/^swipe /);
    expect(Number(r.calls.at(-1)!.split(',')[1])).toBeLessThan(700);
    expect(res.note).toMatch(/scrolled the target out from under .*Settings/);
  });

  it("is pressed in a sheet presented over the tab bar, and a bar's own tab is pressed", async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {tapPoint} = await import('./ui/snapshot.ts');
    // The sheet is listed after the tab bar it is drawn over.
    const bar = tabBar([]);
    const sheet: UiNode[] = [{p: -1, w: 0, c: 'Other', b: [0, 400, 400, 800]}, {p: 3, w: 0, c: 'Button', b: [40, 710, 360, 770], t: 'Done', f: 'c'}];
    expect(tapPoint(buildSnapshot(app, [...bar, ...sheet]), 4).coveredBy).toBeUndefined();
    const r = tabRunner(() => tabBar([]));
    await new DeviceUi(r as never).press('text=Cases');
    expect(r.calls).toEqual(['tap 110,745']);
  });

  it('is pressed in a sheet drawn over a step, its button listed before the step\'s', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // Reading order: the sheet's Cancel sits higher, so it is listed before the step's Next it is drawn over.
    const step: UiNode = {p: -1, w: 0, c: 'Other', b: [0, 0, 400, 800]};
    const sheet: UiNode = {p: -1, w: 0, c: 'Other', b: [0, 500, 400, 800]};
    const cancel: UiNode = {p: 1, w: 0, c: 'Button', b: [40, 710, 360, 770], t: 'Cancel', f: 'c'};
    const next: UiNode = {p: 0, w: 0, c: 'Button', b: [20, 700, 380, 780], t: 'Next', f: 'c'};
    const calls: string[] = [];
    const r = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' || cmd === 'swipe') calls.push(`${cmd} ${args.x},${args.y}`);
        if (cmd === 'tree') return {windows: app, nodes: [step, sheet, cancel, next]};
        if (cmd === 'info') return {width: 400, height: 800};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(r as never).press('text=Cancel');
    expect(calls).toEqual(['tap 200,740']);
  });

  // The shape of an iOS tree under a banner the app's root draws over a native-stack screen with a large title: the
  // banner (an absolutely positioned overlay, a later sibling of the navigator) is listed first, then the navigation
  // bar, then the screen's list.
  const largeTitle = (windows: UiWindow[] = app, over: UiNode[] = []) => {
    const calls: string[] = [];
    const nodes: UiNode[] = [
      {p: -1, w: 0, c: 'Button', b: [16, 67, 386, 139], id: 'push-banner', t: 'Run finished, Sign in passed', f: 'c'},
      {p: -1, w: 0, c: 'NavigationBar', b: [0, 62, 402, 158], id: 'Cases'},
      {p: 1, w: 0, c: 'Text', b: [16, 106, 110, 147], t: 'Cases'},
      {p: 1, w: 0, c: 'Button', b: [346, 62, 390, 106], t: 'Add', f: 'c'},
      {p: -1, w: 0, c: 'CollectionView', b: [0, 0, 402, 874], f: 's'},
      {p: 4, w: 0, c: 'Cell', b: [0, 158, 402, 218], t: 'Sign in', f: 'c'},
      ...over,
    ];
    return {
      nodes,
      calls,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' || cmd === 'swipe') calls.push(`${cmd} ${args.x},${args.y}`);
        if (cmd === 'tree') return {windows, nodes};
        if (cmd === 'info') return {width: 402, height: 874, platform: 'ios'};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };

  it('is pressed in a banner the app draws over a large title, not refused under the navigation bar listed after it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {tapPoint} = await import('./ui/snapshot.ts');
    const r = largeTitle();
    expect(tapPoint(buildSnapshot(app, r.nodes), 0)).toEqual({x: 201, y: 103});
    const res = await new DeviceUi(r as never).press('id=push-banner');
    expect(r.calls).toEqual(['tap 201,103']);
    expect(res.note ?? '').not.toMatch(/under/);
  });

  it("is still refused there under a system alert's button drawn over it", async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const windows: UiWindow[] = [...app, {type: 'app', title: 'Allow?', pkg: 'com.apple.springboard'}];
    const r = largeTitle(windows, [{p: -1, w: 1, c: 'Button', b: [0, 40, 402, 180], t: 'Allow', f: 'c'}]);
    await expect(new DeviceUi(r as never).press('id=push-banner')).rejects.toThrow(/"id=push-banner" is under a system alert: "Allow\?"/);
    expect(r.calls).toEqual([]);
  });
});

describe('a link into the app in front', () => {
  it('is followed until what it did shows, so the next press does not land on what it removes', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const send: UiNode = {p: -1, w: 0, c: 'Button', b: [340, 400, 400, 450], id: 'send', f: 'c', z: 1};
    // A debug overlay over the whole app that a link hides: it takes the taps while it is there.
    const overlay: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 60, 400, 470], f: 's', t: 'debug lines', z: 2};
    let hiddenAt = Infinity;
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(Date.now() >= hiddenAt ? 'send' : 'overlay');
        if (cmd === 'tree') return {windows: app, nodes: Date.now() >= hiddenAt ? [send] : [send, overlay]};
        if (cmd === 'info') return {width: 400, height: 500};
        if (cmd === 'idle') await new Promise(r => setTimeout(r, Number(args.quiet ?? 0)));
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    // The system returns at once; the app acts on the link a moment later.
    const opened = await ui.afterLink(async () => {
      hiddenAt = Date.now() + 400;
      return 'opened';
    });
    expect(opened).toBe('opened');
    expect(Date.now()).toBeGreaterThanOrEqual(hiddenAt);
    await ui.press('id=send');
    expect(taps).toEqual(['send']);
  });

  it('is waited out by a press when what it removes still covers the whole target', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const send: UiNode = {p: -1, w: 0, c: 'Button', b: [340, 400, 400, 450], id: 'send', f: 'c', z: 1};
    const overlay: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 60, 400, 470], f: 's', t: 'debug lines', z: 2};
    const hiddenAt = Date.now() + 150;
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(Date.now() >= hiddenAt ? 'send' : 'overlay');
        if (cmd === 'tree') return {windows: app, nodes: Date.now() >= hiddenAt ? [send] : [send, overlay]};
        if (cmd === 'info') return {width: 400, height: 500};
        if (cmd === 'idle') await new Promise(r => setTimeout(r, Number(args.quiet ?? 0)));
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).press('id=send');
    expect(taps).toEqual(['send']);
    expect(r.note).toBeUndefined();
  });
});

describe("React Native's warnings toast over a target", () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const tab: UiNode = {p: -1, w: 0, c: 'Button', b: [810, 2204, 1080, 2325], id: 'tab-profile', f: 'c'};
  const toast: UiNode[] = [
    {p: -1, w: 0, c: 'Button', b: [26, 2170, 1054, 2295], d: '!, Open debugger to view warnings.', f: 'c'},
    {p: -1, w: 0, c: 'Button', b: [970, 2207, 1022, 2259], f: 'c'},
  ];

  it('is closed with its own dismiss button, then the target gets the tap, and the answer says so', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const taps: string[] = [];
    let shown = true;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(`${args.x},${args.y}`);
          if (args.x === 996 && args.y === 2233) shown = false;
        }
        if (cmd === 'tree') return {windows: app, nodes: shown ? [tab, ...toast] : [tab]};
        if (cmd === 'info') return {width: 1080, height: 2424};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).press('id=tab-profile');
    expect(taps).toEqual(['996,2233', '945,2265']);
    expect(r.note).toMatch(/closed React Native's warnings toast/);
  }, 15_000);

  it('is left alone when the target is not under it, or is the toast itself', async () => {
    const {logBoxToast} = await import('./ui/snapshot.ts');
    expect(logBoxToast(buildSnapshot(app, [tab, ...toast]))?.dismiss.b).toEqual([970, 2207, 1022, 2259]);
    expect(logBoxToast(buildSnapshot(app, [tab, {...toast[0]!, d: 'Open settings'}, toast[1]!]))).toBeUndefined();
    const {DeviceUi} = await import('./ui/device.ts');
    const taps: string[] = [];
    const top: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 100, 540, 200], id: 'search', f: 'c'};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(`${args.x},${args.y}`);
        if (cmd === 'tree') return {windows: app, nodes: [top, tab, ...toast]};
        if (cmd === 'info') return {width: 1080, height: 2424};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=search');
    expect(taps).toEqual(['270,150']);
  }, 15_000);
});

describe('a press whose effect comes late', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const save: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 100, 400, 200], id: 'save', f: 'c'};
  const done: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 300, 400, 400], id: 'done', f: 'c'};

  it('answers unchanged within a second, and the next step waits for the target it brings', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let shownAt = Infinity;
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(`${args.x},${args.y}`);
          if (shownAt === Infinity) shownAt = Date.now() + 900;
        }
        if (cmd === 'tree') return {windows: app, nodes: Date.now() >= shownAt ? [save, done] : [save]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    const first = await ui.press('id=save');
    expect(first.diff.changed).toBe(false);
    // Answered before the effect shows, 900 ms after the tap (the look for a target standing still comes before it).
    expect(Date.now()).toBeLessThan(shownAt);
    await ui.press('id=done');
    expect(taps).toEqual(['200,150', '200,350']);
  }, 15_000);

  it('lets the next step tap the target it brings only once that stops sliding in', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let shownAt = Infinity;
    const taps: string[] = [];
    // An alert that shows up 900 ms after the press and slides in for 300 ms more.
    const alert = (): UiNode => {
      const y = 800 - Math.round(500 * Math.min(1, (Date.now() - shownAt) / 300));
      return {p: -1, w: 0, c: 'Button', b: [0, y, 400, y + 100], id: 'deny', f: 'c'};
    };
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(`${args.x},${args.y}`);
          if (shownAt === Infinity) shownAt = Date.now() + 900;
        }
        if (cmd === 'tree') return {windows: app, nodes: Date.now() >= shownAt ? [save, alert()] : [save]};
        if (cmd === 'info') return {width: 400, height: 1000};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.press('id=save');
    await ui.press('id=deny');
    expect(taps).toEqual(['200,150', '200,350']);
  }, 15_000);

  it('is watched for again after the requests the press started end', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let shownAt = Infinity;
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tree') return {windows: app, nodes: Date.now() >= shownAt ? [save, done] : [save]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    // A request in flight for a second; what it brings renders 400 ms after it ends.
    const networkIdle = async () => {
      await new Promise(r => setTimeout(r, 1000));
      shownAt = Date.now() + 400;
      return true;
    };
    const r = await new DeviceUi(runner as never, {networkIdle}).press('id=save');
    expect(r.diff.lines.join('\n')).toMatch(/#done/);
  }, 15_000);
});

describe('a press that opens a screen sliding in', () => {
  it('answers once its nodes stop moving, so the next press lands where the target ends up', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const open: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 0, 400, 100], id: 'open', f: 'c'};
    let tapped = 0;
    const taps: string[] = [];
    // The sheet's button slides up for 400 ms: its line is there from the first frame, its place is not.
    const sheet = (): UiNode => {
      const y = 900 - Math.round(500 * Math.min(1, (Date.now() - tapped) / 400));
      return {p: -1, w: 0, c: 'Button', b: [0, y, 400, y + 100], id: 'ok', f: 'c'};
    };
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(`${args.x},${args.y}`);
          tapped ||= Date.now();
        }
        if (cmd === 'tree') return {windows: app, nodes: tapped ? [open, sheet()] : [open]};
        if (cmd === 'info') return {width: 400, height: 1000};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.press('id=open');
    expect(Date.now() - tapped).toBeGreaterThanOrEqual(400);
    await ui.press('id=ok');
    expect(taps).toEqual(['200,50', '200,450']);
  }, 15_000);
});

describe('a target still moving when it is pressed', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  /** A banner whose centre is at `ys[k]` on the k-th read of the tree (the last one from then on), and the taps it got. */
  const springing = (ys: (k: number) => number, cls = 'Button', f = 'c') => {
    const taps: string[] = [];
    let reads = 0;
    let readsBeforeTap = -1;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' || cmd === 'longpress' || cmd === 'doubletap') {
          taps.push(`${cmd} ${args.x},${args.y}`);
          if (readsBeforeTap < 0) readsBeforeTap = reads;
        }
        if (cmd === 'tree') {
          const y = ys(reads++);
          return {windows: app, nodes: [{p: -1, w: 0, c: cls, b: [16, y - 36, 386, y + 36], id: 'push-banner', t: 'Run finished', f}]};
        }
        if (cmd === 'info') return {width: 402, height: 874, platform: 'ios'};
        if (cmd === 'text') return {set: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, taps, reads: () => readsBeforeTap};
  };
  const frames = [198, 316, 100, 100];
  const seq = (k: number) => frames[Math.min(k, frames.length - 1)]!;

  it('is tapped where it settles, not where the first snapshot caught it on its way in', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const b = springing(seq);
    const r = await new DeviceUi(b.runner as never).press('id=push-banner');
    expect(b.taps).toEqual(['tap 201,100']);
    expect(r.note ?? '').not.toMatch(/still moving/);
  });

  it('waits for it the same way before a long press and before the tap that focuses a field', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const b = springing(seq);
    await new DeviceUi(b.runner as never).press('id=push-banner', 'longpress');
    expect(b.taps).toEqual(['longpress 201,100']);
    const f = springing(seq, 'TextField', 'e');
    await new DeviceUi(f.runner as never).fill('id=push-banner', 'Ada');
    expect(f.taps[0]).toBe('tap 201,100');
  });

  it('costs a target standing still on the first look two more reads, a quarter second apart', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const b = springing(() => 100);
    const t0 = Date.now();
    await new DeviceUi(b.runner as never).press('id=push-banner');
    expect(b.taps).toEqual(['tap 201,100']);
    // One read to find it, two more to see it stay where it was.
    expect(b.reads()).toBe(3);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('costs a target the reads just before saw standing still nothing more than the read that finds it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const b = springing(() => 100);
    const ui = new DeviceUi(b.runner as never);
    // The last action's settle looked at the screen over a quarter second.
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise(r => setTimeout(r, 130));
      await ui.snapshot();
    }
    await ui.press('id=push-banner');
    expect(b.taps).toEqual(['tap 201,100']);
    expect(b.reads()).toBe(4);
  });

  it('costs a press right after an action that saw the screen stand still only the read that finds it, until input', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // A key sets the banner shaking for a while, past the key's own settle: nothing it saw stood still.
    let shakeUntil = 0;
    let k = 0;
    const b = springing(() => (Date.now() < shakeUntil ? 100 + (k++ % 2) * 10 : 100));
    let reads = 0;
    const readsAtTap: number[] = [];
    const call = b.runner.call;
    b.runner.call = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'tree') reads++;
      if (cmd === 'tap') readsAtTap.push(reads);
      if (cmd === 'key') shakeUntil = Date.now() + 1200;
      return call(cmd, args);
    };
    const ui = new DeviceUi(b.runner as never);
    // The first press changes nothing: its grace looks see the screen stand still.
    await ui.press('id=push-banner');
    await new Promise(r => setTimeout(r, 300));
    const after = reads;
    await ui.press('id=push-banner');
    expect(readsAtTap[1]! - after).toBe(1);
    await ui.key(['enter']);
    await new Promise(r => setTimeout(r, Math.max(0, shakeUntil - Date.now()) + 50));
    const afterKey = reads;
    await ui.press('id=push-banner');
    expect(readsAtTap[2]! - afterKey).toBeGreaterThan(1);
  });

  it('is not taken for standing still where two reads either side of a turning point agree', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // Swinging past its rest to 320 and back up before it settles at 100.
    const swing = [300, 320, 320, 250, 150, 100];
    const b = springing(k => swing[Math.min(k, swing.length - 1)]!);
    await new DeviceUi(b.runner as never).press('id=push-banner');
    expect(b.taps).toEqual(['tap 201,100']);
  });

  it('lands inside a banner springing in on a runner that answers a read within 50 ms of the last from its cache', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // What a device showed: the banner drops in from above the screen (top edge -874), swings past its rest (55) to
    // about 320, back up to the top edge and settles in about a second and a half; each read takes 70 ms, and one sent
    // within 50 ms of the last answer gets that same tree back.
    const shown = Date.now();
    const top = (t: number) => {
      const s = (t - shown) / 1000;
      const zeta = 0.37;
      const omega = 8.45;
      const wd = omega * Math.sqrt(1 - zeta * zeta);
      return 55 + (-874 - 55) * Math.exp(-zeta * omega * s) * (Math.cos(wd * s) + ((zeta * omega) / wd) * Math.sin(wd * s));
    };
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    let cached: {at: number; answer: unknown} | undefined;
    const taps: {x: number; y: number; top: number}[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push({x: Number(args.x), y: Number(args.y), top: top(Date.now())});
        if (cmd === 'tree') {
          const now = Date.now();
          if (cached && now - cached.at <= 50) return cached.answer;
          const y = Math.round(top(now));
          const nodes = y + 89 > 0 ? [{p: -1, w: 0, c: 'Button', b: [12, y, 378, y + 89], id: 'push-banner', t: 'Run finished', f: 'c'}] : [];
          await new Promise(r => setTimeout(r, 70));
          cached = {at: Date.now(), answer: {windows: app, nodes}};
          return cached.answer;
        }
        if (cmd === 'info') return {width: 390, height: 844, platform: 'ios'};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.wait('id=push-banner', {timeoutMs: 5000});
    await ui.press('id=push-banner');
    expect(taps).toHaveLength(1);
    const tap = taps[0]!;
    // Once it has come to rest, not on its way past (a tap there lands on what is under it a moment later), and inside
    // it where it was when the finger came down.
    expect(Math.abs(tap.top - 55)).toBeLessThan(12);
    expect(tap.y).toBeGreaterThan(tap.top);
    expect(tap.y).toBeLessThan(tap.top + 89);
  }, 15_000);

  it('is tapped where it was last seen when it never stands still, and the note says so', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const b = springing(k => (k % 2 ? 300 : 200));
    const r = await new DeviceUi(b.runner as never).press('id=push-banner');
    expect(b.taps).toHaveLength(1);
    const last = b.reads() % 2 ? 200 : 300;
    expect(b.taps[0]).toBe(`tap 201,${last}`);
    expect(r.note).toMatch(/the target was still moving after 1\.5 s: tapped where it was last seen/);
  }, 15_000);
});

describe('a press that starts a navigation after the UI looked quiet', () => {
  it('answers with the screen it led to, not with the first frame of the change', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const home: UiNode[] = [
      {p: -1, w: 0, c: 'Button', b: [0, 100, 1080, 600], id: 'hero', f: 'c'},
      {p: -1, w: 0, c: 'Button', b: [810, 2204, 1080, 2325], id: 'tab-profile', f: 'c'},
    ];
    const leaving = home.slice(0, 1);
    const detail: UiNode[] = [{p: -1, w: 0, c: 'View', b: [0, 0, 1080, 2400], id: 'detail-screen'}, {p: 0, w: 0, c: 'Button', b: [40, 900, 400, 1000], id: 'watch', f: 'c'}];
    let tapped = 0;
    let reads = 0;
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tap') tapped = Date.now();
        // The tab bar goes first; the next screen is mounted a few hundred milliseconds later.
        if (cmd === 'tree') return {windows: app, nodes: !tapped ? home : (reads++, Date.now() - tapped < 400 ? leaving : detail)};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).press('id=hero');
    expect(r.diff.lines.join('\n')).toMatch(/#detail-screen/);
  }, 15_000);
});

describe("iOS's offer to save a password", () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const sheet: UiNode[] = [
    {p: -1, w: 0, c: 'Other', b: [0, 1400, 1179, 2556], t: 'Save Password?'},
    {p: 0, w: 0, c: 'Button', b: [80, 2300, 560, 2420], t: 'Not Now', f: 'c'},
    {p: 0, w: 0, c: 'Button', b: [620, 2300, 1100, 2420], t: 'Save', f: 'c'},
  ];
  const home: UiNode[] = [{p: -1, w: 0, c: 'Other', b: [0, 0, 1179, 200], id: 'user-avatar'}];

  it('is declined with Not Now, so a wait sees the app behind it, and the next press says so', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const taps: string[] = [];
    let shown = true;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(`${args.x},${args.y}`);
          shown = false;
        }
        if (cmd === 'tree') return {windows: app, nodes: shown ? sheet : home};
        if (cmd === 'info') return {width: 1179, height: 2556};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.wait('id=user-avatar', {timeoutMs: 2000});
    expect(taps).toEqual(['320,2360']);
    shown = true;
    const r = await ui.press('id=user-avatar');
    expect(r.note).toMatch(/declined "Save Password\?"/);
  }, 15_000);

  it('is left alone without its Not Now, and nothing else counts as it', async () => {
    const {passwordOffer} = await import('./ui/snapshot.ts');
    expect(passwordOffer(buildSnapshot(app, sheet.slice(0, 1)))).toBeUndefined();
    expect(passwordOffer(buildSnapshot(app, [{...sheet[0]!, t: 'Save your progress?'}, sheet[1]!]))).toBeUndefined();
    expect(passwordOffer(buildSnapshot(app, sheet))?.title).toBe('Save Password?');
  });
});

describe("a phone maker's crash notice over the app", () => {
  const notice: UiWindow[] = [{type: 'app', title: 'Error', pkg: 'com.miui.thirdappassistant'}];
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const home: UiNode[] = [{p: -1, w: 0, c: 'android.widget.EditText', b: [0, 0, 1080, 200], id: 'name'}];

  it('is closed with back, so the next step reaches the app, and the press says so', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const keys: unknown[] = [];
    let shown = true;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key') {
          keys.push(args.code);
          shown = false;
        }
        if (cmd === 'tree') return shown ? {windows: notice, nodes: [{p: -1, w: 0, c: 'android.view.View', b: [0, 0, 1080, 2400], id: 'action_bar_root'}]} : {windows: app, nodes: home};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.wait('id=name', {timeoutMs: 3000});
    expect(keys).toEqual([4]);
    const r = await ui.press('id=name');
    expect(r.note).toMatch(/closed the phone's own crash notice "Error"/);
  }, 15_000);

  it('is only the maker\'s notice package', async () => {
    const {vendorNotice} = await import('./ui/snapshot.ts');
    expect(vendorNotice({windows: app})).toBeUndefined();
    expect(vendorNotice({windows: [{type: 'app', title: '', pkg: 'com.miui.thirdappassistant.extra'}]})).toBeUndefined();
    expect(vendorNotice({windows: [...notice, ...app]})).toBe('Error');
  });
});

describe('a wait whose first read starts the runner', () => {
  it('counts its seconds from that read, so a slow start does not use them up', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    let reads = 0;
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tree') {
          reads++;
          // The first read starts the runner, longer than the whole wait, and sees the shell rather than the app.
          if (reads === 1) await new Promise(r => setTimeout(r, 1500));
          return {windows: app, nodes: reads === 1 ? [] : [{p: -1, w: 0, c: 'Button', b: [0, 0, 400, 100], id: 'later', f: 'c'}]};
        }
        if (cmd === 'info') return {width: 1179, height: 2556};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).wait('id=later', {timeoutMs: 1000});
    expect(reads).toBeGreaterThan(1);
  }, 15_000);
});

describe('a fill', () => {
  const run = async (waitsForFocus: boolean) => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    const field: UiNode = {p: -1, w: 0, c: 'TextField', b: [0, 100, 400, 140], id: 'name', f: 'e'};
    const runner = {
      waitsForFocus,
      call: async (cmd: string) => {
        if (cmd === 'tap' || cmd === 'idle' || cmd === 'text') calls.push(cmd);
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [field]};
        if (cmd === 'info') return {width: 400, height: 500};
        if (cmd === 'text') return {set: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill('id=name', 'Ada');
    return calls.slice(0, calls.indexOf('text') + 1);
  };

  it('types right after its tap on a runner that waits for the focus itself', async () => {
    expect(await run(true)).toEqual(['tap', 'text']);
  });

  it('waits for a quiet screen between its tap and the text on other runners', async () => {
    expect(await run(false)).toEqual(['tap', 'idle', 'text']);
  });
});

describe('a keyboard over the target', () => {
  it('is waited out when it was fullscreen and the app comes back a moment later', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = true;
    let after = 0;
    const calls: string[] = [];
    const greet: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 400, 400, 450], id: 'greet', t: 'Greet', f: 'c'};
    const keys: UiNode = {p: -1, w: 0, c: 'View', b: [0, 0, 400, 500], id: 'keyboard_area'};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap') calls.push(`${cmd} ${JSON.stringify(cmd === 'tap' ? {x: args.x, y: args.y} : args)}`);
        if (cmd === 'key' && args.code === 4) keyboard = false;
        if (cmd === 'tree') {
          // Two snapshots after the keyboard went, the app's window is still missing.
          if (keyboard || after++ < 2) return {windows: [{type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'}], nodes: [keys]};
          return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [greet]};
        }
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=greet');
    expect(calls).toEqual(['key {"code":4}', 'tap {"x":200,"y":425}']);
  });

  it('is scrolled out from under on iOS, never closed with return, which submits the focused field', async () => {
    // A secure field typed key by key brings the keyboard up a moment after the fill; return to close it sent the
    // sign-in form with whatever the field held, and the press then found no button.
    const {DeviceUi} = await import('./ui/device.ts');
    let scrolled = false;
    const calls: string[] = [];
    const list = (): UiNode => ({p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 500], f: 's'});
    const submit = (): UiNode => ({p: 0, w: 0, c: 'Button', b: scrolled ? [0, 200, 400, 250] : [0, 400, 400, 450], id: 'submit', t: 'Sign in', f: 'c'});
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap' || cmd === 'swipe') calls.push(`${cmd} ${JSON.stringify(cmd === 'tap' ? {x: args.x, y: args.y} : cmd === 'key' ? args : {})}`);
        if (cmd === 'key' && args.code === 4) throw new Error('key code 4 has no equivalent on this device (home, enter and del do)');
        if (cmd === 'swipe') scrolled = true;
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}], nodes: [list(), submit(), keys]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=submit');
    expect(calls).toEqual(['swipe {}', 'tap {"x":200,"y":225}']);
  });

  it('is scrolled out from under on iOS for a fill, never closed with return from the field that has the focus', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let scrolled = false;
    const calls: string[] = [];
    const list = (): UiNode => ({p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 500], f: 's'});
    const field = (): UiNode => ({p: 0, w: 0, c: 'SecureTextField', b: scrolled ? [0, 200, 400, 250] : [0, 400, 400, 450], id: 'password', f: 'ep'});
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      waitsForFocus: true,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (['key', 'tap', 'swipe', 'text'].includes(cmd)) calls.push(cmd === 'tap' ? `tap ${args.y}` : cmd === 'key' ? `key ${args.code}` : cmd);
        if (cmd === 'key' && args.code === 4) throw new Error('key code 4 has no equivalent on this device (home, enter and del do)');
        if (cmd === 'swipe') scrolled = true;
        if (cmd === 'text') return {set: true};
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}], nodes: [list(), field(), keys]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill('id=password', 'Secret-1');
    expect(calls).toEqual(['swipe', 'tap 225', 'text']);
  });

  it('taps a control above the keyboard once it stands still, where it ends up, and only once', async () => {
    // A form lifts its submit above the keyboard a moment after the field before it changed: a tap read before that
    // landed where the submit was, or on the scroller still moving, and the submit was never pressed.
    const {DeviceUi} = await import('./ui/device.ts');
    let reads = 0;
    const taps: number[] = [];
    const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 500], f: 's'};
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(Number(args.y));
        if (cmd === 'tree') {
          reads++;
          // Read for the tap at 260, then on its way up, then standing at 200.
          const y = reads === 1 ? 260 : reads === 2 ? 230 : 200;
          return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}], nodes: [list, {p: 0, w: 0, c: 'Button', b: [0, y, 400, y + 30], id: 'submit', t: 'Save', f: 'c'}, keys]};
        }
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=submit');
    expect(taps).toEqual([215]);
  });

  it('presses a still control above the keyboard once, even when the tap shows nothing yet', async () => {
    // A tap that landed can start a request that draws nothing for a while: never pressed again for that, a second
    // press would submit twice.
    const {DeviceUi} = await import('./ui/device.ts');
    const taps: number[] = [];
    const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 500], f: 's'};
    const submit: UiNode = {p: 0, w: 0, c: 'Button', b: [0, 200, 400, 230], id: 'submit', t: 'Save', f: 'c'};
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(Number(args.y));
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}], nodes: [list, submit, keys]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=submit');
    expect(taps).toEqual([215]);
  });

  it('fails where the device has no back (iOS) and the target is in no scroller, never pressing return', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    const submit: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 400, 400, 450], id: 'submit', t: 'Sign in', f: 'c'};
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap') calls.push(`${cmd} ${JSON.stringify(cmd === 'tap' ? {x: args.x, y: args.y} : args)}`);
        if (cmd === 'key' && args.code === 4) throw new Error('key code 4 has no equivalent on this device (home, enter and del do)');
        if (cmd === 'focus') return {input: {c: 'SecureTextField', b: [0, 200, 400, 250], id: 'password'}};
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}], nodes: [submit, keys]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await expect(new DeviceUi(runner as never).press('id=submit')).rejects.toThrow(/only with return.*key enter/);
    expect(calls).toEqual(['key {"code":4}']);
  });

  it('is hidden at once after it was seen standing still, without waiting for a quiet screen again', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = true;
    const calls: string[] = [];
    const submit: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 400, 400, 450], id: 'submit', t: 'Sign in', f: 'c'};
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap' || cmd === 'idle') calls.push(cmd === 'key' ? `key ${args.code}` : cmd);
        if (cmd === 'key' && args.code === 4) keyboard = false;
        if (cmd === 'tree') {
          const app = {type: 'app', title: '', pkg: 'com.example.app'};
          return keyboard ? {windows: [app, {type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'}], nodes: [submit, keys]} : {windows: [app], nodes: [submit]};
        }
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=submit');
    // One wait for the keyboard to stand still, none between that and back.
    expect(calls.slice(0, calls.indexOf('tap'))).toEqual(['idle', 'key 4', 'idle']);
  });

  it('is never closed with return from a multi-line field, where return types a new line', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    const send: UiNode = {p: -1, w: 0, c: 'Button', b: [340, 400, 400, 450], id: 'send', f: 'c'};
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap') calls.push(`${cmd} ${args.code ?? ''}`.trim());
        if (cmd === 'key' && args.code === 4) throw new Error('key code 4 has no equivalent on this device (home, enter and del do)');
        if (cmd === 'focus') return {input: {c: 'TextView', b: [0, 240, 340, 290], id: 'prompt'}};
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}], nodes: [send, keys]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await expect(new DeviceUi(runner as never).press('id=send')).rejects.toThrow(/multi-line field/);
    expect(calls).toEqual(['key 4']);
  });

  it('is hidden when a fullscreen one comes up on the tap of a fill, and the text goes in after', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = false;
    let value = '';
    const calls: string[] = [];
    const field = (): UiNode => ({p: -1, w: 0, c: 'Field', b: [0, 100, 400, 150], id: 'name', t: value, f: 'ce'});
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (['key', 'tap', 'text'].includes(cmd)) calls.push(cmd);
        if (cmd === 'tap') keyboard = true;
        if (cmd === 'key' && args.code === 4) keyboard = false;
        if (cmd === 'text') {
          if (keyboard) return {set: false};
          value = String(args.text);
          return {set: true};
        }
        if (cmd === 'tree') return keyboard ? {windows: [{type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'}], nodes: []} : {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [field()]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill('id=name', 'Ada');
    expect(calls).toEqual(['tap', 'text', 'key', 'text']);
    expect(value).toBe('Ada');
  });

  it('is waited for after a fill, when it comes up a moment after the screen settled', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = false;
    let trees = 0;
    let pressFrom = Infinity;
    const calls: string[] = [];
    const field: UiNode = {p: -1, w: 0, c: 'Field', b: [0, 100, 400, 150], id: 'name', f: 'ce'};
    const greet: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 400, 400, 450], id: 'greet', t: 'Greet', f: 'c'};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (['key', 'tap'].includes(cmd)) calls.push(cmd);
        if (cmd === 'key' && args.code === 4) keyboard = false;
        if (cmd === 'tree') {
          trees++;
          // The press's first look at the screen has no keyboard yet; it is there on the second.
          if (trees === pressFrom + 2) keyboard = true;
          return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, ...(keyboard ? [{type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'}] : [])], nodes: [field, greet]};
        }
        if (cmd === 'info') return {width: 400, height: 500};
        if (cmd === 'text') return {set: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.fill('id=name', 'Ada');
    calls.length = 0;
    pressFrom = trees;
    await ui.press('id=greet');
    expect(calls).toEqual(['key', 'tap']);
  });

  it('is hidden before the tap even when its window shows no views', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = true;
    const calls: string[] = [];
    const greet: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 400, 400, 450], id: 'greet', t: 'Greet', f: 'c'};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap') calls.push(`${cmd} ${JSON.stringify(cmd === 'tap' ? {x: args.x, y: args.y} : args)}`);
        if (cmd === 'key' && args.code === 4) keyboard = false;
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, ...(keyboard ? [{type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'}] : [])], nodes: [greet]};
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=greet');
    expect(calls).toEqual(['key {"code":4}', 'tap {"x":200,"y":425}']);
  });
});

describe('a keyboard still on its way up', () => {
  const app: UiWindow = {type: 'app', title: '', pkg: 'com.example.app'};
  const ime: UiWindow = {type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'};
  // A composer that rides on the keyboard: Send sits just above the keys once they are up, and lower while they
  // still move.
  const screen = (top: number | undefined, value = 'Hi'): {windows: UiWindow[]; nodes: UiNode[]} => {
    const bottom = top ?? 500;
    const nodes: UiNode[] = [
      {p: -1, w: 0, c: 'TextView', b: [0, bottom - 60, 340, bottom - 10], id: 'prompt', t: value, f: 'e'},
      {p: -1, w: 0, c: 'Button', b: [340, bottom - 60, 400, bottom - 10], id: 'send', f: 'c'},
    ];
    if (top === undefined) return {windows: [app], nodes};
    return {windows: [app, ime], nodes: [...nodes, {p: -1, w: 1, c: 'Keyboard', b: [0, top, 400, 500]}]};
  };

  it('is waited out before the press decides the target is under it, so it is not closed with return', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    // The keys rise over three reads; the composer follows them once they stop.
    const tops = [420, 300, 260];
    let trees = 0;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap') calls.push(`${cmd} ${JSON.stringify(cmd === 'tap' ? {x: args.x, y: args.y} : args)}`);
        if (cmd === 'tree') {
          const top = tops[Math.min(trees++, tops.length - 1)]!;
          // Send is still where it was before the keys came up: under them while they rise.
          return trees <= 2 ? {...screen(top), nodes: [...screen(500).nodes, screen(top).nodes[2]!]} : screen(top);
        }
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=send');
    expect(calls).toEqual(['tap {"x":370,"y":225}']);
  });

  it('is waited for at the end of a fill when typing took it down for a moment', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    let top: number | undefined = 260;
    let value = '';
    let typed = 0;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (['key', 'tap', 'text'].includes(cmd)) calls.push(cmd);
        if (cmd === 'text') {
          value = String(args.text);
          // The keys go while the text goes in, and come back a few hundred milliseconds later, rising.
          top = undefined;
          typed = Date.now();
          return {set: true};
        }
        if (cmd === 'tree') {
          if (typed) {
            const since = Date.now() - typed;
            top = since < 400 ? undefined : Math.max(260, 420 - (since - 400));
          }
          return screen(top, value);
        }
        if (cmd === 'info') return {width: 400, height: 500};
        // Quiet once nothing changed for the quiet time, as a runner answers.
        if (cmd === 'idle') await new Promise(r => setTimeout(r, Number(args.quiet ?? 0)));
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.press('id=prompt');
    await ui.fill('id=prompt', 'Make a carousel');
    expect(ui.last?.windows.some(w => w.type === 'ime')).toBe(true);
    expect(ui.last?.nodes.find(n => n.c === 'Keyboard')?.b[1]).toBe(260);
    calls.length = 0;
    await ui.press('id=send');
    expect(calls).toEqual(['tap']);
    expect(value).toBe('Make a carousel');
  }, 15_000);
});

describe('a keyboard that comes up by itself', () => {
  it('is waited for when the target is missing, then hidden', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let trees = 0;
    let keyboard = false;
    let hidden = false;
    const calls: string[] = [];
    const greet: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 100, 400, 150], id: 'greet', t: 'Greet', f: 'c'};
    const face: UiNode = {p: -1, w: 0, c: 'View', b: [0, 0, 400, 400], id: 'watchface'};
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' || cmd === 'tap') calls.push(cmd);
        if (cmd === 'key' && args.code === 4) {
          keyboard = false;
          hidden = true;
        }
        if (cmd === 'tree') {
          // A fullscreen keyboard on its way: first the app is gone from the list, then the keyboard is there.
          if (++trees === 2 && !hidden) keyboard = true;
          if (hidden) return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [greet]};
          return keyboard ? {windows: [{type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'}], nodes: []} : {windows: [{type: 'app', title: '', pkg: 'com.example.face'}], nodes: [face]};
        }
        if (cmd === 'info') return {width: 400, height: 400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('id=greet');
    expect(calls).toEqual(['key', 'tap']);
  });
});

describe('a tap that only closed the keyboard', () => {
  it('is pressed again, so the control gets it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = true;
    let greeted = false;
    const calls: string[] = [];
    const greet: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 100, 400, 150], id: 'greet', t: 'Greet', f: 'c'};
    const keys: UiNode = {p: -1, w: 1, c: 'Keyboard', b: [0, 300, 400, 500]};
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tap') {
          calls.push(cmd);
          // A list that spends the first tap on the keyboard.
          if (keyboard) keyboard = false;
          else greeted = true;
        }
        if (cmd === 'tree') {
          const nodes = [greet, ...(greeted ? [{p: -1, w: 0, c: 'Text', b: [0, 160, 400, 200], t: 'Hello'} as UiNode] : []), ...(keyboard ? [keys] : [])];
          return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, ...(keyboard ? [{type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}] : [])], nodes};
        }
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).press('id=greet');
    expect(calls).toEqual(['tap', 'tap']);
    expect(greeted).toBe(true);
    expect(r.note).toMatch(/pressed again/);
  });
});

describe('a tap whose control closes the keyboard itself', () => {
  it('is not pressed again when what it did shows a moment later', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let keyboard = true;
    let saved = false;
    const calls: string[] = [];
    const save: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 100, 400, 150], id: 'save', t: 'Save', f: 'c'};
    // Its keys have labels, so the keyboard going is a change of the screen.
    const keys: UiNode = {p: -1, w: 1, c: 'Key', b: [0, 300, 400, 500], t: 'return', f: 'c'};
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tap') {
          calls.push(cmd);
          // The control takes the tap, closes the keyboard at once and shows that it saved after a moment.
          keyboard = false;
          setTimeout(() => (saved = true), 450);
        }
        // The keyboard going down is a stream of events: the runner is quiet only once it is down.
        if (cmd === 'idle') {
          await new Promise(r => setTimeout(r, 300));
          return {idle: true};
        }
        if (cmd === 'tree') {
          const nodes = [save, ...(saved ? [{p: -1, w: 0, c: 'Text', b: [0, 160, 400, 200], t: 'Saved'} as UiNode] : []), ...(keyboard ? [keys] : [])];
          return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}, ...(keyboard ? [{type: 'ime', title: 'keyboard', pkg: 'com.apple.keyboard'}] : [])], nodes};
        }
        if (cmd === 'info') return {width: 400, height: 500};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).press('id=save');
    expect(calls).toEqual(['tap']);
    expect(saved).toBe(true);
    expect(r.note ?? '').not.toMatch(/pressed again/);
  });
});

describe('focus map', () => {
  it('tells apart cells that share one id', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const cells: UiNode[] = ['A', 'B', 'C'].map((t, i) => ({p: -1, w: 0, c: 'Cell', b: [i * 100, 0, i * 100 + 90, 90], id: 'AppCell', t, f: 'cf'}));
    let at = 0;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'focus') return {input: cells[at]};
        if (cmd === 'key') at = args.code === 22 ? Math.min(2, at + 1) : args.code === 21 ? Math.max(0, at - 1) : at;
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: cells.map((c, i) => ({...c, f: i === at ? 'cfF' : 'cf'}))};
        if (cmd === 'info') return {width: 300, height: 100};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    const map = await ui.focusMap(60);
    expect(map.reached).toBe(3);
    expect(map.unreached).toEqual([]);
    expect(map.traps).toEqual([]);
  });
});

describe('focus map on a list that scrolls under the focus', () => {
  it('keeps nodes without ids apart by text, not by bounds that move', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const rows = ['One', 'Two', 'Three'];
    let at = 0;
    // The focused row is always drawn at the top: the list scrolls with the focus.
    const node = (i: number): UiNode => ({p: -1, w: 0, c: 'Cell', b: [0, (i - at) * 60 + 100, 800, (i - at) * 60 + 150], t: rows[i], f: i === at ? 'cfF' : 'cf'});
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'focus') return {input: node(at)};
        if (cmd === 'key') at = args.code === 20 ? Math.min(2, at + 1) : args.code === 19 ? Math.max(0, at - 1) : at;
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: rows.map((_, i) => node(i))};
        if (cmd === 'info') return {width: 800, height: 600};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const map = await new DeviceUi(runner as never).focusMap(60);
    expect(map).toMatchObject({reached: 3, focusable: 3, unreached: [], traps: []});
  });
});

describe('back where the device has no back key (iOS)', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const pushed: UiNode[] = [
    {p: -1, w: 0, c: 'NavigationBar', b: [0, 62, 402, 116], id: 'Settings'},
    {p: 0, w: 0, c: 'Button', b: [16, 62, 60, 106], t: 'Back', id: 'BackButton', f: 'c'},
    {p: 0, w: 0, c: 'Text', b: [168, 74, 234, 94], t: 'Settings'},
    {p: -1, w: 0, c: 'Text', b: [141, 458, 261, 498], t: 'Settings', id: 'settings_screen'},
  ];

  it("finds UIKit's back button, or the bar's first button at its start, and nothing on a root screen", async () => {
    const {backButton} = await import('./ui/snapshot.ts');
    expect(backButton(buildSnapshot(app, pushed))).toBe(1);
    const titled = pushed.map(n => (n.id === 'BackButton' ? {...n, id: undefined, t: 'Inbox'} : n));
    expect(backButton(buildSnapshot(app, titled))).toBe(1);
    // A root screen's bar holds only an action on its end.
    const root: UiNode[] = [pushed[0]!, {p: 0, w: 0, c: 'Button', b: [340, 62, 390, 106], t: 'Edit', f: 'c'}];
    expect(backButton(buildSnapshot(app, root))).toBeUndefined();
  });

  it('finds a back button in a header the app draws itself, at its top left only, by a name that is back', async () => {
    const {backButton} = await import('./ui/snapshot.ts');
    const screen: UiNode = {p: -1, w: 0, c: 'Other', b: [0, 0, 402, 874]};
    const header = (b: [number, number, number, number], named: Partial<UiNode>): UiNode[] => [screen, {p: 0, w: 0, c: 'Button', b, f: 'c', ...named}, {p: 0, w: 0, c: 'Text', b: [141, 458, 261, 498], t: 'Detail 7'}];
    expect(backButton(buildSnapshot(app, header([8, 60, 80, 100], {t: 'Back'})))).toBe(1);
    expect(backButton(buildSnapshot(app, header([8, 60, 80, 100], {id: 'header-back', d: 'Go back'})))).toBe(1);
    expect(backButton(buildSnapshot(app, header([8, 60, 80, 100], {d: 'chevron.backward'})))).toBe(1);
    // Not named back, not at the top, or not at the left: not a back button.
    expect(backButton(buildSnapshot(app, header([8, 60, 80, 100], {t: 'Feedback'})))).toBeUndefined();
    expect(backButton(buildSnapshot(app, header([8, 700, 80, 740], {t: 'Back'})))).toBeUndefined();
    expect(backButton(buildSnapshot(app, header([300, 60, 390, 100], {t: 'Back'})))).toBeUndefined();
    // A screen of a few nodes at its top: where the header ends is told by the screen's size.
    const few: UiNode[] = [{p: -1, w: 0, c: 'Button', b: [16, 63, 72, 101], t: 'Back', f: 'c'}, {p: -1, w: 0, c: 'Text', b: [16, 101, 374, 129], t: 'Detail 42'}];
    expect(backButton(buildSnapshot(app, few), {width: 390, height: 844})).toBe(0);
  });

  const device = async (nodes: UiNode[]) => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    let back = false;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' && args.code === 4) throw new Error('key code 4 has no equivalent on this device (home, enter and del do)');
        if (cmd === 'tap' || cmd === 'swipe') {
          calls.push(`${cmd} ${JSON.stringify(cmd === 'tap' ? {x: args.x, y: args.y} : args)}`);
          back = true;
        }
        if (cmd === 'tree') return {windows: app, nodes: back ? [{p: -1, w: 0, c: 'Text', b: [0, 100, 400, 140], t: 'Home', id: 'home'}] : nodes};
        if (cmd === 'info') return {width: 402, height: 874};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {ui: new DeviceUi(runner as never), calls};
  };

  it("presses the navigation bar's back button", async () => {
    const {ui, calls} = await device(pushed);
    const r = await ui.key(['back']);
    expect(calls).toEqual(['tap {"x":38,"y":84}']);
    expect(r.note).toMatch(/navigation bar's back button "Back"/);
  });

  it('swipes in from the left edge when there is no back button', async () => {
    const {ui, calls} = await device(pushed.slice(3));
    const r = await ui.key(['back']);
    expect(calls).toEqual(['swipe {"x1":1,"y1":437,"x2":302,"y2":437,"duration":300}']);
    expect(r.note).toMatch(/swiped in from the left edge/);
  });

  // The tree seen on an iPhone simulator right after a save: the app's root draws a toast over the navigator, listed
  // ahead of the navigation bar, and it holds the back button's tap point. A tap there went to the toast and the
  // screen stayed, three runs in three.
  const toasted: UiNode[] = [
    {p: -1, w: 0, c: 'Other', b: [0, 0, 390, 124], id: 'notification-list'},
    {p: 0, w: 0, c: 'Other', b: [12, 47, 378, 117], id: 'toast-success', t: 'Test case created, Test case has been created successfully.'},
    {p: -1, w: 0, c: 'NavigationBar', b: [0, 47, 390, 101], id: 'Test Case'},
    {p: 2, w: 0, c: 'Button', b: [16, 47, 116, 91], t: 'Cases', id: 'BackButton', f: 'c'},
    {p: 2, w: 0, c: 'Text', b: [156, 59, 234, 79], t: 'Test Case'},
    {p: -1, w: 0, c: 'Other', b: [0, 101, 390, 844], id: 'case-detail-screen'},
  ];

  it('takes a toast listed ahead of the navigation bar for a cover of its back button, and not the toasts holder', async () => {
    const {overBar} = await import('./ui/snapshot.ts');
    expect(overBar(buildSnapshot(app, toasted), 3, {x: 66, y: 69})).toBe(1);
    // Gone, the holder is left: it shows nothing of its own.
    expect(overBar(buildSnapshot(app, toasted.filter(n => n.id !== 'toast-success').map(n => ({...n, p: n.p > 1 ? n.p - 1 : n.p}))), 2, {x: 66, y: 69})).toBeUndefined();
    // Beside the point, it covers nothing there; a control outside any navigation bar is never under such a cover.
    expect(overBar(buildSnapshot(app, toasted), 3, {x: 66, y: 120})).toBeUndefined();
    expect(overBar(buildSnapshot(app, toasted), 5, {x: 66, y: 69})).toBeUndefined();
  });

  const covered = async (gone: number) => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    let reads = 0;
    let back = false;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'key' && args.code === 4) throw new Error('key code 4 has no equivalent on this device (home, enter and del do)');
        if (cmd === 'tap' || cmd === 'swipe') {
          calls.push(`${cmd} after ${reads} reads`);
          // A tap on the back button while the toast covers it goes to the toast: the screen stays.
          if (cmd === 'swipe' || reads >= gone) back = true;
        }
        if (cmd === 'tree') {
          reads++;
          if (back) return {windows: app, nodes: [{p: -1, w: 0, c: 'Other', b: [0, 101, 390, 844], id: 'cases-screen'}]};
          return {windows: app, nodes: reads >= gone ? toasted.filter(n => n.id !== 'toast-success').map(n => ({...n, p: n.p > 1 ? n.p - 1 : n.p})) : toasted};
        }
        if (cmd === 'info') return {width: 390, height: 844};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {ui: new DeviceUi(runner as never), calls};
  };

  it('presses the back button only once the toast over it has gone', async () => {
    const {ui, calls} = await covered(4);
    const r = await ui.key(['back']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^tap after [4-9] reads$/);
    expect(r.note).toMatch(/pressed the navigation bar's back button "Cases" once what covered it went \(\d+\.\d s\)/);
    expect(r.note ?? '').not.toMatch(/nothing changed/);
  });

  it('swipes in from the left edge when the toast stays over the back button', async () => {
    const {ui, calls} = await covered(Number.POSITIVE_INFINITY);
    const r = await ui.key(['back']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^swipe /);
    expect(r.note).toMatch(/the back button stayed under "Test case created, Test case has been cr…" for 6 s: swiped in from the left edge/);
  }, 15_000);
});

describe('the step an action answers with', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const tree: UiNode[] = [
    {p: -1, w: 0, c: 'FrameLayout', b: [0, 0, 1080, 2400]},
    {p: 0, w: 0, c: 'Button', b: [40, 100, 1040, 200], t: 'Sign in', id: 'sign-in', f: 'c'},
    {p: 0, w: 0, c: 'EditText', b: [40, 300, 1040, 380], h: 'Email', id: 'email', f: 'ce'},
  ];
  const ui = async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const runner = {
      call: async (cmd: string) => (cmd === 'tree' ? {windows: app, nodes: tree} : cmd === 'info' ? {width: 1080, height: 2400} : cmd === 'text' ? {set: true} : {idle: true}),
      stop: async () => undefined,
    };
    return new DeviceUi(runner as never);
  };

  it('names the selector a flow would use when the action got a ref or plain words, and stays quiet otherwise', async () => {
    const d = await ui();
    await d.snapshot();
    expect((await d.press('@e1')).step).toBe('press id=sign-in');
    expect((await d.press('Sign in')).step).toBe('press id=sign-in');
    expect((await d.press('id=sign-in')).step).toBeUndefined();
    expect((await d.fill('@e2', 'a@example.test')).step).toBe('fill id=email "a@example.test"');
    expect((await d.fill('id=email', 'a@example.test')).step).toBeUndefined();
  }, 30_000);
});

describe('the outcome a recorded press is checked by', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const ime: UiWindow = {type: 'ime', title: '', pkg: 'com.example.keyboard'};
  const form: UiNode[] = [
    {p: -1, w: 0, c: 'FrameLayout', b: [0, 0, 1080, 2400]},
    {p: 0, w: 0, c: 'Button', b: [40, 100, 1040, 200], t: 'Apply', id: 'apply', f: 'c'},
    {p: 0, w: 0, c: 'TextView', b: [40, 300, 1040, 380], t: 'Enter a code'},
  ];

  it('is a control that appeared, an id first, never a count or a keyboard key', async () => {
    const {outcomeStep} = await import('./ui/snapshot.ts');
    const before = buildSnapshot(app, form);
    const after = buildSnapshot([...app, ime], [
      ...form,
      {p: 0, w: 0, c: 'TextView', b: [40, 400, 1040, 460], t: '3 items, 10% off'},
      {p: 0, w: 0, c: 'TextView', b: [40, 500, 1040, 560], t: 'Code applied'},
      {p: 0, w: 0, c: 'View', b: [40, 600, 1040, 660], id: 'discount'},
      {p: -1, w: 1, c: 'Key', b: [0, 2000, 100, 2100], t: 'q', f: 'c'},
    ]);
    expect(outcomeStep(before, after)).toBe('expect id=discount');
    expect(outcomeStep(before, buildSnapshot(app, [...form, {p: 0, w: 0, c: 'TextView', b: [40, 500, 1040, 560], t: 'Code applied'}]))).toBe('expect text="Code applied"');
  });

  it('is the new text of a control that kept its id', async () => {
    const {outcomeStep} = await import('./ui/snapshot.ts');
    const status = (t?: string): UiNode => ({p: 0, w: 0, c: 'TextView', b: [40, 500, 1040, 560], id: 'greeting', ...(t ? {t} : {})});
    expect(outcomeStep(buildSnapshot(app, [...form, status()]), buildSnapshot(app, [...form, status('Hello, Ada')]))).toBe('expect text="Hello, Ada"');
    expect(outcomeStep(buildSnapshot(app, [...form, status('Hello, Ada')]), buildSnapshot(app, [...form, status('Hello, Bob')]))).toBe('expect text="Hello, Bob"');
  });

  it('is a control that went away when nothing appeared, and nothing when the screen only moved', async () => {
    const {outcomeStep} = await import('./ui/snapshot.ts');
    const before = buildSnapshot(app, form);
    expect(outcomeStep(before, buildSnapshot(app, form.slice(0, 2)))).toBe('expect gone text="Enter a code"');
    expect(outcomeStep(before, buildSnapshot(app, form))).toBeUndefined();
  });

  it('follows the press in a recording', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let pressed = false;
    const runner = {
      call: async (cmd: string) => {
        if (cmd === 'tap') pressed = true;
        if (cmd === 'tree') return {windows: app, nodes: pressed ? [...form, {p: 0, w: 0, c: 'TextView', b: [40, 500, 1040, 560], t: 'Code applied'}] : form};
        return cmd === 'info' ? {width: 1080, height: 2400} : {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    ui.startRecording();
    await ui.press('Apply');
    expect(ui.stopRecording()).toEqual(['press id=apply', 'expect text="Code applied"']);
  }, 30_000);
});

describe("a button of the shell's alert", () => {
  const withAlert: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: 'Allow?', pkg: 'com.apple.springboard'}];
  const appOnly: UiWindow[] = [withAlert[0]!];
  const camera: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 0, 400, 50], id: 'camera', t: 'Camera', f: 'c'};
  const deny: UiNode = {p: -1, w: 1, c: 'Button', b: [50, 400, 190, 450], id: 'kTCCServiceCamera-deny-button', t: 'Don’t Allow', f: 'c'};
  /** A shell whose alert drops the first `drops` taps on its button (the alert still animating in) and closes `closeMs` after one that takes. */
  const shell = (drops: number, closeMs = 0) => {
    let closedAt = Infinity;
    const taps: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(String(args.window));
          if (taps.length > drops) closedAt = Date.now() + closeMs;
        }
        if (cmd === 'tree') return Date.now() >= closedAt ? {windows: appOnly, nodes: [camera]} : {windows: withAlert, nodes: [camera, deny]};
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'idle') await new Promise(r => setTimeout(r, Number(args.quiet ?? 0)));
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, taps};
  };

  it('that stays after the press did not take it, and is pressed once more, said in the note', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = shell(1);
    const r = await new DeviceUi(runner as never).press('id=kTCCServiceCamera-deny-button');
    expect(taps).toEqual(['com.apple.springboard', 'com.apple.springboard']);
    expect(r.note).toMatch(/did not take the first tap: pressed again/);
  });

  it('is not pressed again while its alert is only on its way out', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = shell(0, 700);
    const r = await new DeviceUi(runner as never).press('id=kTCCServiceCamera-deny-button');
    expect(taps).toHaveLength(1);
    expect(r.note ?? '').not.toMatch(/pressed again/);
  });

  it('fails the press when the alert stays after the second press too, instead of passing it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = shell(5);
    await expect(new DeviceUi(runner as never).press('id=kTCCServiceCamera-deny-button')).rejects.toThrow(/alert stayed after two presses/);
    expect(taps).toHaveLength(2);
  });
});

describe("a button of Android's permission request", () => {
  const withPrompt: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: '', pkg: 'com.google.android.permissioncontroller'}];
  const allow: UiNode = {p: -1, w: 1, c: 'Button', b: [50, 400, 350, 450], id: 'permission_allow_button', t: 'Allow', f: 'c'};
  const fine: UiNode = {p: -1, w: 1, c: 'RadioButton', b: [50, 300, 190, 350], id: 'permission_location_accuracy_radio_fine', t: 'Precise', f: 'cx'};
  /** A permission request that drops the first `drops` taps (still animating in); its choice of accuracy never closes it. */
  const prompt = (drops: number) => {
    let closed = false;
    const taps: number[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(Number(args.y));
          if (taps.length > drops && Number(args.y) > 400) closed = true;
        }
        if (cmd === 'tree') return closed ? {windows: [withPrompt[0]!], nodes: []} : {windows: withPrompt, nodes: [fine, allow]};
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'idle') await new Promise(r => setTimeout(r, Number(args.quiet ?? 0)));
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, taps};
  };

  it('that stays after the press did not take it, and is pressed once more', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = prompt(1);
    const r = await new DeviceUi(runner as never).press('text="Allow"');
    expect(taps).toHaveLength(2);
    expect(r.note).toMatch(/did not take the first tap: pressed again/);
  });

  it('is tapped once the request stands still, not where its button is on the way in', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    // The request slides up: its Allow starts 300 lower, where Don't allow ends up, and rises 100 a read.
    let reads = 0;
    const taps: number[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') taps.push(Number(args.y));
        if (cmd === 'tree') {
          if (taps.length) return {windows: [withPrompt[0]!], nodes: []};
          const off = Math.max(0, 300 - 100 * reads++);
          return {windows: withPrompt, nodes: [{...allow, b: [50, 400 + off, 350, 450 + off]}]};
        }
        if (cmd === 'info') return {width: 400, height: 900};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).press('text="Allow"');
    expect(taps).toEqual([425]);
  });

  it('leaves its choice of accuracy alone: a radio button keeps the request up', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = prompt(0);
    const r = await new DeviceUi(runner as never).press('id=permission_location_accuracy_radio_fine');
    expect(taps).toHaveLength(1);
    expect(r.note ?? '').not.toMatch(/pressed again/);
  });
});

describe("a button of an app's Android dialog (AlertDialog, React Native's Alert)", () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}, {type: 'app', title: '', pkg: 'com.example.app'}];
  const row: UiNode = {p: -1, w: 0, c: 'ViewGroup', b: [0, 300, 400, 360], t: 'Sign out', f: 'c'};
  const title: UiNode = {p: -1, w: 1, c: 'TextView', b: [40, 380, 360, 420], id: 'alertTitle', t: 'Sign out?'};
  const cancel: UiNode = {p: -1, w: 1, c: 'Button', b: [120, 480, 230, 530], id: 'button2', t: 'Cancel', f: 'c'};
  const ok: UiNode = {p: -1, w: 1, c: 'Button', b: [240, 480, 360, 530], id: 'button1', t: 'Sign out', f: 'c'};
  /** A dialog that drops the first `drops` taps (still coming in); `again` is the dialog its button brings up next. */
  const dialog = (drops: number, again?: UiNode) => {
    let shown: 'first' | 'next' | 'none' = 'first';
    const taps: number[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') {
          taps.push(Number(args.x));
          if (taps.length > drops) shown = again && shown === 'first' ? 'next' : 'none';
        }
        if (cmd === 'tree') return shown === 'none' ? {windows: [app[0]!], nodes: [row]} : {windows: [app[1]!, app[0]!], nodes: [{...(shown === 'next' ? again! : title), w: 0}, {...cancel, w: 0}, {...ok, w: 0}, {...row, w: 1}]};
        if (cmd === 'info') return {width: 400, height: 900};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, taps};
  };

  it('is pressed once more when the dialog stays, as one still coming in drops the tap', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = dialog(1);
    const r = await new DeviceUi(runner as never).press('text=Sign out');
    // The dialog's button, not the row behind it, both times.
    expect(taps).toEqual([300, 300]);
    expect(r.note).toMatch(/dialog's button did not take the first tap: pressed again/);
  });

  it('is pressed once when it closes the dialog, and never on the next question it brings up', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const plain = dialog(0);
    expect((await new DeviceUi(plain.runner as never).press('text=Sign out')).note ?? '').not.toMatch(/pressed again/);
    expect(plain.taps).toHaveLength(1);
    const sure = dialog(0, {...title, t: 'Are you sure?'});
    expect((await new DeviceUi(sure.runner as never).press('text=Sign out')).note ?? '').not.toMatch(/pressed again/);
    expect(sure.taps).toHaveLength(1);
  });

  it('says so, without failing, when the app keeps its dialog open', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {runner, taps} = dialog(5);
    const r = await new DeviceUi(runner as never).press('text=Sign out');
    expect(taps).toHaveLength(2);
    expect(r.note).toMatch(/pressed twice and the dialog stayed/);
  });
});

describe('a fill the field dropped keys of', () => {
  it('says that the runner typed it again key by key, which a render budget over the fill counts', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const name: UiNode = {p: -1, w: 0, c: 'TextField', b: [0, 0, 400, 50], id: 'name', f: 'cfe'};
    const runner = {
      waitsForFocus: true,
      call: async (cmd: string) => {
        if (cmd === 'tree') return {windows: app, nodes: [name]};
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'text') return {set: true, retyped: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).fill('id=name', 'Budget');
    expect(r.note).toMatch(/dropped keys typed in one go: cleared and typed again key by key/);
  });
});

describe('a secure fill the keyboard did not type', () => {
  it('says that the runner pasted it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const secret: UiNode = {p: -1, w: 0, c: 'SecureTextField', b: [0, 0, 400, 50], id: 'password', f: 'cfep'};
    const runner = {
      waitsForFocus: true,
      call: async (cmd: string) => {
        if (cmd === 'tree') return {windows: app, nodes: [secret]};
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'text') return {set: true, pasted: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).fill('id=password', 'Secret-1');
    expect(r.note).toMatch(/the keyboard did not type it all: pasted/);
  });

  it('says that it went in from the edit menu, where a Cyrillic layout dropped the letters and ⌘V', async () => {
    // Seen on a simulator whose first keyboard is Russian: "Smoke-pass-123" typed as 5 of 14 (only the digits and
    // dashes), two ⌘V changed nothing; the edit menu's Paste filled it.
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const secret: UiNode = {p: -1, w: 0, c: 'SecureTextField', b: [0, 0, 400, 50], id: 'password', f: 'cfep'};
    const runner = {
      waitsForFocus: true,
      call: async (cmd: string) => {
        if (cmd === 'tree') return {windows: app, nodes: [secret]};
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'text') return {set: true, pasted: true, pasteVia: 'menu'};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).fill('id=password', 'Smoke-pass-123');
    expect(r.note).toMatch(/the keyboard did not type it all: pasted from the edit menu/);
  });
});

describe('a fill of a field that moves as it takes the focus', () => {
  type Screen = {windows: UiWindow[]; nodes: UiNode[]};
  const app: UiWindow = {type: 'app', title: '', pkg: 'com.example.app'};
  const ime: UiWindow = {type: 'ime', title: 'Keyboard', pkg: 'com.example.ime'};
  const field = (b: UiNode['b'], more: Partial<UiNode> = {}): UiNode => ({p: -1, w: 0, c: 'EditText', b, id: 'prompt', f: 'cfe', ...more});

  /** An Android runner: `text` with bounds goes to the editable node at exactly those, and `back` closes the keyboard, which takes the focus. */
  const run = async (selector: string, rest: Screen, tapped: (look: number) => Screen) => {
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    const typed: UiNode[] = [];
    let open = false;
    let looks = 0;
    const screen = () => (open ? tapped(looks) : rest);
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (['key', 'tap', 'text'].includes(cmd)) calls.push(cmd);
        if (cmd === 'tap') open = true;
        if (cmd === 'key') open = false;
        if (cmd === 'tree') {
          if (open) looks++;
          const s = screen();
          return {windows: s.windows, nodes: s.nodes.map(n => ({...n, ...(typed.some(t => t.id === n.id && t.d === n.d) ? {t: 'Hello'} : {})}))};
        }
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'text') {
          const at = screen().nodes.find(n => n.f?.includes('e') && (args.bounds ? String(n.b) === String(args.bounds) : n.f.includes('F')));
          if (at) typed.push(at);
          return {set: !!at};
        }
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill(selector, 'Hello');
    return {calls, typed, open};
  };

  it('types into it where it is now and leaves the keyboard and the focus as the tap left them', async () => {
    const r = await run('id=prompt', {windows: [app], nodes: [field([50, 800, 350, 840])]}, () => ({windows: [app, ime], nodes: [field([10, 400, 390, 480], {f: 'cfeF'})]}));
    expect(r.calls).toEqual(['tap', 'text', 'text']);
    expect(r.open).toBe(true);
    expect(r.typed).toHaveLength(1);
  });

  it('follows it while it is still on its way', async () => {
    // Read at one place and gone from it by the time the text comes: the tries before the third look miss it.
    const {DeviceUi} = await import('./ui/device.ts');
    const calls: string[] = [];
    let top = 800;
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (['key', 'tap', 'text'].includes(cmd)) calls.push(cmd);
        if (cmd === 'tap') top = 700;
        if (cmd === 'tree') return {windows: top < 800 ? [app, ime] : [app], nodes: [field([10, top, 390, top + 40], top < 800 ? {f: 'cfeF'} : {})]};
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'text') {
          if (top > 500) top -= 100;
          return {set: String(args.bounds) === String([10, top, 390, top + 40])};
        }
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never).fill('id=prompt', '');
    expect(calls).not.toContain('key');
    expect(calls.filter(c => c === 'tap')).toHaveLength(1);
  });

  it('is not tapped again when no keyboard shows', async () => {
    const r = await run('id=prompt', {windows: [app], nodes: [field([50, 800, 350, 840])]}, () => ({windows: [app], nodes: [field([10, 700, 390, 780], {f: 'cfeF'})]}));
    expect(r.calls).toEqual(['tap', 'text', 'text']);
  });

  it('is tapped again where it is now when it moved without taking the focus', async () => {
    const r = await run('id=prompt', {windows: [app], nodes: [field([50, 800, 350, 840])]}, () => ({windows: [app], nodes: [field([10, 700, 390, 780])]}));
    expect(r.calls).toEqual(['tap', 'text', 'tap', 'text']);
  });

  it('is the one that took the focus when its label went or another of its id is gone from the screen', async () => {
    const a = field([0, 100, 400, 150], {d: 'First'});
    const b = field([0, 800, 400, 850], {d: 'Second'});
    const c = field([0, 860, 400, 900], {d: 'Third'});
    const r = await run('label=Second', {windows: [app], nodes: [a, b, c]}, () => ({windows: [app, ime], nodes: [{...b, b: [0, 300, 400, 350], f: 'cfeF'}, {...c, b: [0, 360, 400, 400]}]}));
    expect(r.typed.map(n => n.d)).toEqual(['Second']);
    expect(r.calls).not.toContain('key');
    const unlabelled = await run('label=Second', {windows: [app], nodes: [b]}, () => ({windows: [app, ime], nodes: [field([0, 300, 400, 350], {f: 'cfeF'})]}));
    expect(unlabelled.calls).toEqual(['tap', 'text', 'text']);
  });

  it('is never another field alike that held the focus before the tap', async () => {
    const {fieldNow, buildSnapshot} = await import('./ui/snapshot.ts');
    const held = field([0, 100, 400, 150], {d: 'First', f: 'cfeF'});
    const target = field([0, 800, 400, 850], {d: 'Second'});
    const before = buildSnapshot([app], [held, target]);
    const now = buildSnapshot([app], [{...held, b: [0, 50, 400, 100]}, {...target, b: [0, 700, 400, 750]}]);
    expect(fieldNow(now, 'label=Second', before, before.nodes[1]!)?.d).toBe('Second');
    expect(fieldNow(now, 'label=Gone', before, before.nodes[1]!)).toBeUndefined();
  });

  it('is reached under a fullscreen keyboard by closing it, as before', async () => {
    const r = await run('id=prompt', {windows: [app], nodes: [field([50, 300, 350, 340])]}, () => ({windows: [ime], nodes: []}));
    expect(r.calls).toEqual(['tap', 'text', 'key', 'text']);
  });
});

describe('a fill whose tap the field did not take', () => {
  it('taps the field once more and types, said in the note, instead of failing the fill', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const name: UiNode = {p: -1, w: 0, c: 'TextField', b: [0, 0, 400, 50], id: 'name', f: 'cfe'};
    let taps = 0;
    const runner = {
      waitsForFocus: true,
      call: async (cmd: string) => {
        if (cmd === 'tap') taps++;
        if (cmd === 'tree') return {windows: app, nodes: [name]};
        if (cmd === 'info') return {width: 400, height: 900};
        // The first tap was dropped: no field has the focus until the second.
        if (cmd === 'text') return {set: taps >= 2};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).fill('id=name', 'Ada');
    expect(taps).toBe(2);
    expect(r.note).toMatch(/did not take the first tap: tapped again/);
  });
});

describe("a fill whose text went to the keyboard's window", () => {
  /** A field that takes the text on typing number `takes` (the ones before went to the keyboard coming up); `shown` is what its text then reads. */
  const run = async (takes: number, flags = 'cfe', shown = 'Ada') => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const typed: unknown[] = [];
    const runner = {
      waitsForFocus: true,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'text') typed.push(args.bounds);
        if (cmd === 'tree') {
          const name: UiNode = {p: -1, w: 0, c: 'TextField', b: typed.length ? [0, 300, 400, 350] : [0, 600, 400, 650], id: 'name', f: flags, ...(typed.length >= takes ? {t: shown} : {})};
          return {windows: app, nodes: [name]};
        }
        if (cmd === 'info') return {width: 400, height: 900};
        if (cmd === 'text') return {set: true};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).fill('id=name', 'Ada');
    return {typed, note: r.note ?? ''};
  };

  it('is typed again into the field where it is now, said in the note', async () => {
    const {typed, note} = await run(2);
    expect(typed).toEqual([[0, 600, 400, 650], [0, 300, 400, 350]]);
    expect(note).toMatch(/the text went to the keyboard's window, not the field: typed into the field again/);
  });

  it('is typed once into a field that took it, whatever the field makes of it', async () => {
    expect((await run(1)).typed).toHaveLength(1);
    expect((await run(1, 'cfe', '(555) 0100')).typed).toHaveLength(1);
  });

  it('is typed once into a password field, which shows no text to compare', async () => {
    expect((await run(2, 'cfep')).typed).toHaveLength(1);
  });
});

describe('an app the runner does not find in front', () => {
  const shell: UiWindow[] = [{type: 'app', title: '', pkg: 'com.apple.springboard'}];
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const icon: UiNode = {p: -1, w: 0, c: 'Icon', b: [40, 100, 140, 200], t: 'Settings', f: 'c'};
  const field: UiNode = {p: -1, w: 0, c: 'TextField', b: [40, 300, 1040, 380], id: 'email', f: 'cfe'};
  const runnerOf = (front: () => UiWindow[], name?: string) => ({
    app: name,
    call: async (cmd: string) => {
      if (cmd === 'tree') return {windows: front(), nodes: front()[0].pkg === 'com.example.app' ? [field] : [icon]};
      if (cmd === 'info') return {width: 1080, height: 2400};
      if (cmd === 'text') return {set: false};
      return {idle: true};
    },
    stop: async () => undefined,
  });

  it('says so on the snapshot and in the error of a type, when the screen read is the shell', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const {formatResult} = await import('./format.ts');
    const ui = new DeviceUi(runnerOf(() => shell, 'com.example.app') as never);
    const snap = await ui.snapshot();
    const note = ui.notInFront(snap);
    expect(note).toMatch(/^com\.example\.app is not in front: the runner reads com\.apple\.springboard/);
    expect(formatResult('snapshot', {lines: snap.lines, note})).toMatch(/^note: com\.example\.app is not in front/);
    await expect(ui.type('hello')).rejects.toThrow(/^no focused text field to type into — com\.example\.app is not in front/);
  });

  it('keeps quiet on a shell screen once the app has been in front, but still tells why an action failed there', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let front = app;
    const ui = new DeviceUi(runnerOf(() => front, 'com.example.app') as never);
    expect(ui.notInFront(await ui.snapshot())).toBeUndefined();
    front = shell;
    expect(ui.notInFront(await ui.snapshot())).toBeUndefined();
    await expect(ui.type('hello')).rejects.toThrow(/com\.example\.app is not in front/);
  });

  it('says nothing for a runner that names no app', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const ui = new DeviceUi(runnerOf(() => shell) as never);
    expect(ui.notInFront(await ui.snapshot())).toBeUndefined();
    await expect(ui.type('hello')).rejects.toThrow(/^no focused text field to type into$/);
  });
});

describe('a target its list has scrolled out of sight (an Apple runner gives whole frames)', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  // A list that ends above a tab bar, which is not drawn over it: the row's lower part is clipped by the list.
  const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 700], f: 's'};
  const tab: UiNode = {p: -1, w: 0, c: 'Button', b: [0, 700, 240, 800], t: 'Home', f: 'cS'};
  const row = (top: number): UiNode => ({p: 0, w: 0, c: 'Button', b: [20, top, 380, top + 80], t: 'Compare plans', f: 'c'});

  it('reaches the centre only inside the list and the screen, and names what is at the centre otherwise', async () => {
    const {tapPoint} = await import('./ui/snapshot.ts');
    expect(tapPoint(buildSnapshot(app, [list, tab, row(400)]), 2)).toEqual({x: 200, y: 440});
    // Centre at 720, under the tab: the nearest point inside the list, clear of its edge.
    const under = tapPoint(buildSnapshot(app, [list, tab, row(680)]), 2);
    expect(under).toMatchObject({edge: true, coveredBy: expect.stringMatching(/Home/), cover: [0, 700, 400, 1e9]});
    expect(under.y).toBeLessThan(700 - 4);
    // Only its top edge peeks in: no point is left to tap.
    const peek = tapPoint(buildSnapshot(app, [list, tab, row(696)]), 2);
    expect(peek).toMatchObject({edge: true, x: 200, y: 736});
  });

  it('drags a target out from under the keyboard from beside a text field, where a drag would move the cursor', () => {
    const app = {type: 'app', title: 'MyApp', pkg: 'com.example.app'};
    const screen = (above: {c: string; f: string}) =>
      buildSnapshot([app], [
        {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 466, 678], f: 's'},
        {p: 0, w: 0, b: [16, 352, 366, 374], t: 'Ada', ...above},
        {p: 0, w: 0, c: 'Button', b: [16, 390, 59, 410], t: 'Greet', f: 'c'},
      ]);
    // On a low screen the field stands right above its keyboard.
    expect(outFromUnder(screen({c: 'TextField', f: 'e'}), 2, [0, 374, 466, 678])).toEqual({x1: 38, y1: 342, x2: 38, y2: 296});
    expect(outFromUnder(screen({c: 'Text', f: ''}), 2, [0, 374, 466, 678])).toEqual({x1: 38, y1: 364, x2: 38, y2: 318});
  });

  it('keeps iOS taps out of the home indicator and the status bar for content that scrolls', async () => {
    const {tapPoint, iosTapArea} = await import('./ui/snapshot.ts');
    expect(iosTapArea(402, 874)).toEqual({width: 402, height: 874, top: 44, bottom: 34});
    expect(iosTapArea(874, 402)).toMatchObject({top: 0, bottom: 21});
    expect(iosTapArea(375, 667)).toMatchObject({top: 20, bottom: 0});
    expect(iosTapArea(1032, 1376)).toMatchObject({top: 0, bottom: 20});
    const full: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 402, 874], f: 's'};
    const item: UiNode = {p: 0, w: 0, c: 'Button', b: [20, 826, 382, 896], t: 'Collect', f: 'c'};
    const r = tapPoint(buildSnapshot(app, [full, item]), 1, iosTapArea(402, 874));
    expect(r).toMatchObject({edge: true, coveredBy: 'the home indicator'});
    // A fixed control the app put low on the screen is the app's to take.
    const fixed: UiNode = {p: -1, w: 0, c: 'Button', b: [20, 830, 382, 870], t: 'Close', f: 'c'};
    expect(tapPoint(buildSnapshot(app, [fixed]), 0, iosTapArea(402, 874))).toEqual({x: 201, y: 850});
  });

  it('counts as in sight for a scroll until only once its centre is', async () => {
    const {inSight} = await import('./ui/snapshot.ts');
    expect(inSight(buildSnapshot(app, [list, tab, row(696)]), 'Compare plans')).toBe(false);
    expect(inSight(buildSnapshot(app, [list, tab, row(500)]), 'Compare plans')).toBe(true);
    expect(inSight(buildSnapshot(app, [list, tab]), 'Compare plans')).toBe(false);
    // A node the runner reports cut (a web element partly out of its list or the window) is not, centre or no centre.
    expect(inSight(buildSnapshot(app, [list, tab, {...row(500), cut: true}]), 'Compare plans')).toBe(false);
  });

  const device = (scrolls: boolean, ios = false) => {
    const calls: string[] = [];
    let top = 680;
    return {
      calls,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' || cmd === 'swipe') calls.push(`${cmd} ${args.x ?? args.x1},${args.y ?? args.y1}${cmd === 'swipe' ? `→${args.y2}` : ''}`);
        if (cmd === 'swipe' && scrolls) top -= Number(args.y1) - Number(args.y2);
        if (cmd === 'tree') return {windows: app, nodes: scrolls ? [list, tab, row(top)] : [{...list, f: undefined}, tab, {...row(top), p: -1}, {...list, c: 'Other', f: undefined, b: [0, 0, 400, 700]}]};
        if (cmd === 'info') return {width: 400, height: 800, ...(ios ? {platform: 'ios'} : {})};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };

  it('is scrolled into the list before the press, so the tab under it is not pressed', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = device(true);
    const res = await new DeviceUi(r as never).press('text=Compare plans');
    expect(r.calls[0]).toMatch(/^swipe 200,690→/);
    const y = Number(r.calls.at(-1)!.split(',')[1]);
    expect(r.calls.at(-1)).toMatch(/^tap /);
    expect(y).toBeLessThan(700);
    expect(res.note).toMatch(/scrolled the target out from under .*Home/);
  });

  it('scrolls on until the target is in sight, not when its top edge peeks in', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let top = 900;
    const calls: string[] = [];
    const r = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'swipe') {
          calls.push('swipe');
          // The first swipe leaves only the top edge in sight, above the bar.
          top = calls.length === 1 ? 696 : 400;
        }
        if (cmd === 'tree') return {windows: app, nodes: [list, tab, ...(top < 800 ? [row(top)] : [])]};
        if (cmd === 'info') return {width: 400, height: 800};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const res = await new DeviceUi(r as never).scrollUntil('down', 'text=Compare plans');
    expect(calls).toEqual(['swipe', 'swipe']);
    expect(res.note).toBeUndefined();
  });
});

describe('a press of a control further down the list, not on the screen', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  // A phone's list of 40 rows, 60 pt each; the runner reads only what is on the screen, as both runners do.
  const phone = (opts: {list?: boolean} = {}) => {
    const calls: string[] = [];
    let offset = 0;
    const end = 40 * 60 - 700;
    return {
      calls,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') calls.push(`tap ${args.x},${args.y}`);
        if (cmd === 'swipe') {
          calls.push('swipe');
          offset = Math.max(0, Math.min(end, offset + Number(args.y1) - Number(args.y2)));
        }
        if (cmd === 'tree') {
          const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 100, 400, 800], f: opts.list === false ? undefined : 's'};
          const rows = Array.from({length: 40}, (_, i): UiNode => ({p: 0, w: 0, c: 'Button', b: [0, 100 + i * 60 - offset, 400, 160 + i * 60 - offset], t: `Row ${i + 1}`, f: 'c'}));
          return {windows: app, nodes: [list, ...rows.filter(r => r.b[3] > 100 && r.b[1] < 800)]};
        }
        if (cmd === 'info') return {width: 400, height: 874, platform: 'ios'};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };

  it('scrolls the list until it is in sight, taps it, and says so', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = phone();
    const res = await new DeviceUi(r as never).press('text="Row 25"');
    expect(r.calls.filter(c => c === 'swipe').length).toBeGreaterThan(1);
    expect(r.calls.at(-1)).toMatch(/^tap 200,\d+$/);
    const y = Number(r.calls.at(-1)!.split(',')[1]);
    expect(y).toBeGreaterThan(100);
    expect(y).toBeLessThan(800);
    expect(res.note).toMatch(/scrolled the list down \d+ times to bring the target into view/);
  });

  it('fails naming how far it looked when the list holds no such control, and taps nothing', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = phone();
    await expect(new DeviceUi(r as never).press('text="Row 99"')).rejects.toThrow(/^nothing matches "text="Row 99"" — not on the screen, and \d+ swipes down its list to the end and back up did not bring it/);
    expect(r.calls.some(c => c.startsWith('tap'))).toBe(false);
  });

  it('does not swipe on a screen with no list', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const r = phone({list: false});
    await expect(new DeviceUi(r as never).press('text="Row 25"')).rejects.toThrow(/^nothing matches "text="Row 25"" — and no list on the screen to scroll to it/);
    expect(r.calls).toEqual([]);
  });
});

describe('a press right after a scroll', () => {
  it('waits for the list to stop gliding before it taps', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 400, 800], f: 's'};
    let top = 600;
    // After the swipe the list glides on for a few looks, a little less each time.
    let glide = [0];
    const log: string[] = [];
    const r = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'swipe') {
          top = 300;
          glide = [40, 20, 8, 3, 1];
        }
        if (cmd === 'tap') log.push(`tap ${args.y} while ${glide.length ? 'gliding' : 'still'}`);
        if (cmd === 'tree') {
          top -= glide.shift() ?? 0;
          return {windows: app, nodes: [list, {p: 0, w: 0, c: 'Button', b: [20, top, 380, top + 60], t: 'Buy', f: 'c'}, {p: 0, w: 0, c: 'Text', b: [20, top - 100, 380, top - 60], t: 'Header'}]};
        }
        if (cmd === 'info') return {width: 400, height: 800};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(r as never);
    await ui.snapshot();
    // The swipe's own answer may stop watching early (a runner that calls the screen quiet); the press looks again.
    await ui.swipe('up');
    glide = [6, 2];
    await ui.press('text=Buy');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/while still$/);
  }, 20_000);
});

describe('a wait for a target among many alike controls', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  /** Twenty quick replies shown twice (two answers), texts on two lines: what a chat with inline buttons shows. */
  const replies = (extra: UiNode[] = []): UiNode[] => {
    const list: UiNode[] = [{p: -1, w: 0, c: 'Window', b: [0, 0, 400, 4000]}];
    for (let copy = 0; copy < 2; copy++) {
      const row = list.push({p: 0, w: 0, c: 'Other', b: [0, copy * 2000, 400, copy * 2000 + 1900]}) - 1;
      for (let i = 0; i < 20; i++) list.push({p: row, w: 0, c: 'Button', f: 'c', t: `🤷 Option ${i},\nnever studied it`, b: [0, copy * 2000 + i * 50, 400, copy * 2000 + i * 50 + 40]});
    }
    return [...list, ...extra];
  };
  const runner = (nodesAt: (read: number) => UiNode[]) => {
    let reads = 0;
    return {
      reads: () => reads,
      call: async (cmd: string) => {
        if (cmd === 'tree') return {windows: app, nodes: nodesAt(++reads)};
        if (cmd === 'info') return {width: 400, height: 4000, platform: 'ios'};
        return {idle: true};
      },
      stop: async () => undefined,
    };
  };

  it('returns soon after the target shows, and a wait that runs out names the closest controls in bounded time', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const answer: UiNode = {p: 0, w: 0, c: 'StaticText', b: [0, 3950, 400, 3990], t: 'What do you want to learn?'};
    const late = runner(read => (read > 4 ? replies([answer]) : replies()));
    const t0 = Date.now();
    await new DeviceUi(late as never).wait('text~=/want.to.learn/', {timeoutMs: 5000});
    expect(late.reads()).toBe(5);
    // Four polls of 300 ms; every poll of the old code computed a hint that never ended.
    expect(Date.now() - t0).toBeLessThan(2500);
    const never = runner(() => replies());
    const t1 = Date.now();
    await expect(new DeviceUi(never as never).wait('text="Option, never studied"', {timeoutMs: 600})).rejects.toThrow(/timed out after 1s waiting for "text="Option, never studied"" — closest: @e\d+ button "🤷 Option/);
    expect(Date.now() - t1).toBeLessThan(3000);
  }, 15_000);
});

describe('a fill on a runner that types into the focused field', () => {
  // The tap returns before the app has moved the keyboard focus: typed at once, the text goes to the field that
  // held the focus before.
  const email = (): UiNode => ({p: -1, w: 0, c: 'TextField', b: [0, 100, 400, 150], id: 'auth-email', f: 'cfe', t: 'a@example.test'});
  const password = (): UiNode => ({p: -1, w: 0, c: 'SecureTextField', b: [0, 200, 400, 250], id: 'auth-password', f: 'cfep'});
  /** `arrives(taps, looks)`: whether the focus is on the password field after that many taps on it and looks at the focus since. */
  const fake = (arrives: (taps: number, looks: number) => boolean) => {
    const typed: string[] = [];
    let taps = 0;
    let looks = 0;
    const focused = () => (taps > 0 && arrives(taps, looks) ? password() : email());
    const runner = {
      waitsForFocus: true,
      typesIntoFocus: true,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' && args.y === 225) {
          taps++;
          looks = 0;
        }
        if (cmd === 'focus') {
          looks++;
          return {input: focused()};
        }
        if (cmd === 'text') {
          typed.push(`${focused().id} ${args.text}`);
          return {set: true};
        }
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [email(), password()]};
        if (cmd === 'info') return {width: 400, height: 900};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, typed, taps: () => taps};
  };

  it('types only once the focus has come to its field', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake((_, looks) => looks > 3);
    await new DeviceUi(f.runner as never).fill('id=auth-password', 'Secret-1');
    expect(f.typed).toEqual(['auth-password Secret-1']);
    expect(f.taps()).toBe(1);
  });

  it('taps its field once more when the focus has not come, and types once it has', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(taps => taps >= 2);
    const r = await new DeviceUi(f.runner as never).fill('id=auth-password', 'Secret-1');
    expect(f.typed).toEqual(['auth-password Secret-1']);
    expect(f.taps()).toBe(2);
    expect(r.note).toMatch(/did not take the keyboard focus at first: tapped again/);
  });

  it('fails naming the field that holds the focus, typing nothing, when the focus stays there', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(() => false);
    await expect(new DeviceUi(f.runner as never).fill('id=auth-password', 'Secret-1')).rejects.toThrow(/"id=auth-password" did not take the keyboard focus after two taps: TextField #auth-email "a@example.test" holds it/);
    expect(f.typed).toEqual([]);
  }, 10_000);

  it('types after a press of the field only once the focus has come to it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake((_, looks) => looks > 3);
    const ui = new DeviceUi(f.runner as never);
    await ui.press('id=auth-password');
    await ui.type('Secret-1');
    expect(f.typed).toEqual(['auth-password Secret-1']);
  });

  it('refuses to type after a press of the field when the focus stays on another one', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(() => false);
    const ui = new DeviceUi(f.runner as never);
    await ui.press('id=auth-password');
    await expect(ui.type('Secret-1')).rejects.toThrow(/"id=auth-password" did not take the keyboard focus within 1500 ms: TextField #auth-email/);
    expect(f.typed).toEqual([]);
  });
});

describe('the keyboard focus of a field that moves while it is typed into', () => {
  // A form scrolls the field (or its submit button) above the keyboard as the keyboard comes up: the field holding
  // the focus is the target where it is now, and a field that only took the target's old place is not.
  const field = (b: UiNode['b'], id?: string): UiNode => ({p: -1, w: 0, c: 'TextField', b, ...(id ? {id} : {}), f: 'cfe'});
  const probe = (focused: () => UiNode | undefined, relocate: () => UiNode | undefined) => {
    const taps: UiNode[] = [];
    return {taps, probe: {focused: async () => focused(), relocate: async () => relocate(), tap: async (n: UiNode) => void taps.push(n)}};
  };

  it('takes the same field scrolled to new bounds for the one that holds the focus', async () => {
    const {holdsFocus} = await import('./ui/focus.ts');
    expect(holdsFocus(field([0, 420, 400, 470], 'auth-email'), field([0, 700, 400, 750], 'auth-email'))).toBe(true);
  });

  it('never takes another field at the target\'s old bounds for the one that holds the focus', async () => {
    const {holdsFocus} = await import('./ui/focus.ts');
    expect(holdsFocus(field([0, 700, 400, 750], 'auth-password'), field([0, 700, 400, 750], 'auth-email'))).toBe(false);
    expect(holdsFocus(field([0, 700, 400, 750]), field([0, 700, 400, 750], 'auth-email'))).toBe(false);
  });

  it('types into a field with an id that scrolled between the tap and the keys, with no second tap', async () => {
    const {awaitFocus} = await import('./ui/focus.ts');
    const moved = field([0, 420, 400, 470], 'auth-email');
    const p = probe(() => moved, () => moved);
    const r = await awaitFocus('id=auth-email', field([0, 700, 400, 750], 'auth-email'), p.probe, true);
    expect(r).toEqual({node: moved, retapped: false});
    expect(p.taps).toEqual([]);
  });

  it('types into a field without an id that scrolled, once its selector finds it at its new bounds', async () => {
    const {awaitFocus} = await import('./ui/focus.ts');
    const moved = field([0, 420, 400, 470]);
    const p = probe(() => moved, () => moved);
    const r = await awaitFocus('label=Email', field([0, 700, 400, 750]), p.probe, true);
    expect(r).toEqual({node: moved, retapped: false});
    expect(p.taps).toEqual([]);
  });

  it('refuses to type when another field took the focus at the target\'s old bounds', async () => {
    const {awaitFocus} = await import('./ui/focus.ts');
    const other = field([0, 700, 400, 750], 'auth-password');
    const p = probe(() => other, () => field([0, 420, 400, 470], 'auth-email'));
    await expect(awaitFocus('id=auth-email', field([0, 700, 400, 750], 'auth-email'), p.probe, true)).rejects.toThrow(/"id=auth-email" did not take the keyboard focus after two taps: TextField #auth-password holds it — nothing typed/);
    expect(p.taps).toHaveLength(1);
  }, 10_000);

  it('fills a field that the form scrolls up as the keyboard comes, typing once into it', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const typed: string[] = [];
    let tapped = false;
    let value: string | undefined;
    const now = (): UiNode => ({...field(tapped ? [0, 420, 400, 470] : [0, 700, 400, 750], 'auth-email'), ...(value ? {t: value} : {})});
    const runner = {
      waitsForFocus: true,
      typesIntoFocus: true,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') tapped = true;
        if (cmd === 'focus') return tapped ? {input: now()} : {};
        if (cmd === 'text') {
          typed.push(`${now().id} ${String(args.text)} at ${JSON.stringify(args.bounds)}`);
          value = String(args.text);
          return {set: true};
        }
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: [now()]};
        if (cmd === 'info') return {width: 400, height: 900};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const r = await new DeviceUi(runner as never).fill('id=auth-email', 'user@example.test');
    expect(typed).toEqual(['auth-email user@example.test at [0,420,400,470]']);
    expect(r.note ?? '').not.toMatch(/tapped again/);
  });
});

describe('a fill whose last key makes the app move on', () => {
  // An entered code submits itself on its last key: the screen changes and the field goes, or it stays and gives up
  // the keyboard focus (cleared, the app busy with the code). The keys all went: the fill is done.
  const code = (t?: string): UiNode => ({p: -1, w: 0, c: 'TextField', b: [0, 300, 400, 350], id: 'code', f: 'cfe', ...(t ? {t} : {})});
  const other = (): UiNode => ({p: -1, w: 0, c: 'TextField', b: [0, 400, 400, 450], id: 'email', f: 'cfe', t: 'a@example.test'});
  const heading = (): UiNode => ({p: -1, w: 0, c: 'StaticText', b: [0, 100, 400, 140], t: 'Two-step verification is on'});
  type Screen = 'code' | 'cleared' | 'next';
  /** `answer(text)`: what the runner's `text` does — moves the screen on and answers, or throws. */
  const fake = (answer: (text: string) => {screen: Screen; reply: Record<string, unknown>}, focus: (screen: Screen, tapped: boolean) => UiNode | undefined) => {
    const typed: string[] = [];
    let screen: Screen = 'code';
    let tapped = false;
    const runner = {
      waitsForFocus: true,
      typesIntoFocus: true,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap') tapped = true;
        if (cmd === 'focus') {
          const input = focus(screen, tapped);
          return input ? {input} : {};
        }
        if (cmd === 'text') {
          typed.push(String(args.text));
          const r = answer(String(args.text));
          screen = r.screen;
          return r.reply;
        }
        if (cmd === 'tree') return {windows: [{type: 'app', title: '', pkg: 'com.example.app'}], nodes: screen === 'next' ? [heading()] : [code(), other()]};
        if (cmd === 'info') return {width: 400, height: 900};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    return {runner, typed};
  };
  const onCode = (screen: Screen, tapped: boolean) => (screen === 'code' && tapped ? code() : undefined);

  it('succeeds when the field goes away with the last key, saying so, and types nothing again', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(() => ({screen: 'next', reply: {set: true, gone: true}}), onCode);
    const r = await new DeviceUi(f.runner as never).fill('id=code', '123456');
    expect(f.typed).toEqual(['123456']);
    expect(r.note).toMatch(/the field went away as the last key went in \(the app moved on\): taken as typed/);
  });

  it('succeeds without typing again when the field stays but gives up the focus, cleared, as the last key goes in', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(() => ({screen: 'cleared', reply: {set: true, left: true}}), onCode);
    const r = await new DeviceUi(f.runner as never).fill('id=code', '123456');
    // Typed again, the code would be submitted twice.
    expect(f.typed).toEqual(['123456']);
    expect(r.note).toMatch(/gave up the keyboard focus as the last key went in/);
  });

  it('still types nothing when another field holds the focus before any key', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(() => ({screen: 'next', reply: {set: true, gone: true}}), () => other());
    await expect(new DeviceUi(f.runner as never).fill('id=code', '123456')).rejects.toThrow(/"id=code" did not take the keyboard focus after two taps: TextField #email "a@example.test" holds it — nothing typed/);
    expect(f.typed).toEqual([]);
  }, 10_000);

  it('fails with how many keys went in when the field goes away with keys still to type', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const f = fake(() => {
      throw new Error('the field went away after 3 of 6 keys typed one by one: typing stopped, 3 keys not typed — the screen changed before the text was in');
    }, onCode);
    await expect(new DeviceUi(f.runner as never).fill('id=code', '123456')).rejects.toThrow(/the field went away after 3 of 6 keys typed one by one: typing stopped, 3 keys not typed/);
    expect(f.typed).toEqual(['123456']);
  });
});

describe('a runner that settles by comparing trees', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const button = (t: string, y: number) => ({p: -1, w: 0, c: 'Button', b: [0, y, 300, y + 40], t, f: 'c'});
  /** A list screen whose row opens a detail screen; `back` on it returns to the list, its back button left in the tree for `leftMs`. */
  const navigating = (leftMs: number) => {
    let screen: 'list' | 'detail' = 'detail';
    let backAt = 0;
    const list = [button('General', 100), button('Privacy', 150), button('Display', 200)];
    const detail = [button('Back', 40), button('About', 100), button('Storage', 150)];
    return {
      settlesByTrees: true,
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tap' && screen === 'detail' && Number(args.y) < 80) [screen, backAt] = ['list', Date.now()];
        if (cmd === 'tree') {
          const nodes = screen === 'detail' ? detail : Date.now() - backAt < leftMs ? [button('Back', 40), ...list] : list;
          return {windows: app, nodes};
        }
        if (cmd === 'idle') {
          // Quiet after the quiet time: the trees it compared agreed.
          await new Promise(r => setTimeout(r, Number(args.quiet ?? 120) + 10));
          return {idle: true};
        }
        if (cmd === 'info') return {width: 402, height: 874, platform: 'ios'};
        return {};
      },
      stop: async () => undefined,
    };
  };

  it('with the probe in the app: waits on the app, not the runner, and still answers with the screen a back leads to', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const runner = navigating(100);
    const idles: unknown[] = [];
    const call = runner.call;
    runner.call = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'idle') idles.push(args);
      return call(cmd, args);
    };
    const asked: number[] = [];
    // The app moves for 60 ms after the tap (its transition), then stands still.
    const ui = new DeviceUi(runner as never, {
      appQuiet: async quietMs => {
        asked.push(quietMs);
        await new Promise(r => setTimeout(r, 60 + quietMs));
        return {idle: true, busy: true};
      },
    });
    await ui.snapshot();
    const t0 = Date.now();
    const r = await ui.press('text=Back');
    expect(r.diff.lines.join('\n')).toContain('General');
    expect(r.diff.lines.join('\n')).not.toContain('Back');
    expect(idles).toEqual([]);
    expect(asked.length).toBeGreaterThan(0);
    // No leftover wait of its own: the tree's lag is covered by one more look.
    expect(r.phases?.leftover).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('without an answer from the probe (none in the app, another app in front) settles by trees as before', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const ui = new DeviceUi(navigating(250) as never, {appQuiet: async () => undefined});
    await ui.snapshot();
    const r = await ui.press('text=Back');
    expect(r.diff.lines.join('\n')).not.toContain('Back');
    expect(r.phases?.leftover).toBeGreaterThan(0);
  });

  it('with the probe in the app: the tap asks the runner to wait for the event loop only, as a playing video never lets its animations end', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const runner = navigating(100);
    const taps: Record<string, unknown>[] = [];
    const call = runner.call;
    runner.call = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'tap') taps.push(args);
      return call(cmd, args);
    };
    // Something of the app animates for good (a video): the probe says it is busy, the target stands still.
    const ui = new DeviceUi(runner as never, {appQuiet: async () => ({idle: false, busy: true})});
    await ui.snapshot();
    await ui.press('text=Back');
    expect(taps.length).toBe(1);
    expect(taps[0]).toMatchObject({animations: false});
  });

  it('with the probe in the app: typing asks the runner to wait for the event loop only too, so a fill beside a playing video does not time out', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
    const field: UiNode = {p: -1, w: 0, c: 'EditText', b: [100, 100, 900, 200], id: 'name', f: 'ce'};
    const texts: Record<string, unknown>[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'tree') return {windows: app, nodes: [field]};
        if (cmd === 'info') return {width: 1080, height: 2400};
        if (cmd === 'text') {
          texts.push(args);
          return {set: true};
        }
        return {idle: true};
      },
      stop: async () => undefined,
    };
    await new DeviceUi(runner as never, {appQuiet: async () => ({idle: false, busy: true})}).fill('id=name', 'Ada');
    expect(texts.length).toBeGreaterThan(0);
    for (const t of texts) expect(t).toMatchObject({animations: false});
  });

  it('without an answer from the probe the tap keeps the runner’s wait for animations, which a control animating in needs', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const runner = navigating(100);
    const taps: Record<string, unknown>[] = [];
    const call = runner.call;
    runner.call = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'tap') taps.push(args);
      return call(cmd, args);
    };
    const ui = new DeviceUi(runner as never, {appQuiet: async () => undefined});
    await ui.snapshot();
    await ui.press('text=Back');
    expect(taps.length).toBe(1);
    expect(taps[0]).not.toHaveProperty('animations');
  });

  it('answers a navigation back with the screen it leads to, not one still holding the screen it left', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    const ui = new DeviceUi(navigating(250) as never);
    await ui.snapshot();
    const r = await ui.press('text=Back');
    expect(r.diff.lines.join('\n')).toContain('General');
    expect(r.diff.lines.join('\n')).not.toContain('Back');
  });
});

describe('a target off the screen, seen on it before', () => {
  const app: UiWindow[] = [{type: 'app', title: '', pkg: 'com.example.app'}];
  const list: UiNode = {p: -1, w: 0, c: 'ScrollView', b: [0, 0, 1080, 2000], f: 's'};
  /** A list of 40 rows 100 px high under a title bar, scrolled `offset` px: the rows on the screen are in the tree. */
  const screen = (offset: number): UiNode[] => [
    {p: -1, w: 0, c: 'TextView', b: [0, 0, 1080, 100], t: 'Settings'},
    list,
    ...Array.from({length: 40}, (_, i) => ({p: 1, w: 0, c: 'Button', b: [0, 100 + i * 100 - offset, 1080, 200 + i * 100 - offset] as [number, number, number, number], t: `Row ${i}`, f: 'c'})).filter(n => n.b[1] >= 100 && n.b[3] <= 2000),
  ];

  it('lies the way the rows it was seen with moved', async () => {
    const {sideOf} = await import('./ui/seen.ts');
    const top = buildSnapshot(app, screen(0));
    const down = buildSnapshot(app, screen(1500));
    expect(sideOf([top], down, 'text=Row 2', 2400)).toBe('up');
    expect(sideOf([down], top, 'text=Row 30', 2400)).toBe('down');
    // Never seen, or seen with no row in common: unknown.
    expect(sideOf([top], down, 'text=Row 39', 2400)).toBeUndefined();
    expect(sideOf([buildSnapshot(app, screen(3000))], top, 'text=Row 35', 2400)).toBeUndefined();
  });

  it('tells how far a list moved between two reads, by the rows they share, the title bar aside', async () => {
    const {scrolledBy} = await import('./ui/seen.ts');
    expect(scrolledBy(buildSnapshot(app, screen(0)), buildSnapshot(app, screen(30)))).toBe(30);
    expect(scrolledBy(buildSnapshot(app, screen(500)), buildSnapshot(app, screen(480)))).toBe(20);
    expect(scrolledBy(buildSnapshot(app, screen(0)), buildSnapshot(app, screen(0)))).toBe(0);
    expect(scrolledBy(buildSnapshot(app, screen(0)), buildSnapshot(app, screen(3000)))).toBeUndefined();
  });

  it('is scrolled to that way first by a press, not down to the end of the list and back', async () => {
    const {DeviceUi} = await import('./ui/device.ts');
    let offset = 0;
    const swipes: string[] = [];
    const runner = {
      call: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'swipe') {
          const dy = Number(args.y2) - Number(args.y1);
          swipes.push(dy > 0 ? 'finger down' : 'finger up');
          offset = Math.max(0, Math.min(2200, offset - dy));
        }
        if (cmd === 'tree') return {windows: app, nodes: screen(offset)};
        if (cmd === 'info') return {width: 1080, height: 2400};
        return {idle: true};
      },
      stop: async () => undefined,
    };
    const ui = new DeviceUi(runner as never);
    await ui.snapshot();
    // Scrolled down elsewhere (a press further down, a back to the list): Row 2 is above now.
    offset = 1500;
    await ui.snapshot();
    const t0 = Date.now();
    await ui.press('text=Row 2');
    // Known to be up the list: no second's wait for it to show up on its own first.
    expect(Date.now() - t0).toBeLessThan(1400);
    expect(swipes[0]).toBe('finger down');
    expect(swipes).not.toContain('finger up');
  });
});
