import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parseIdbHierarchy } from './idb-backend.js';
import { demangleClassName, mapGuestElement } from './idb-guest-tree.js';
import type { UIElement } from './types.js';
import { findElement } from '../utils/element.js';

const fixture = (name: string): string =>
  readFileSync(join(__dirname, '__fixtures__', name), 'utf8');
const guestTree = (name: string): Record<string, unknown> =>
  (JSON.parse(fixture(name)) as { tree: Record<string, unknown> }).tree;

const depth = (element: UIElement): number =>
  1 + Math.max(0, ...(element.children ?? []).map(depth));

describe('mapGuestElement', () => {
  it('maps the guest read of a screen like idb axbridge maps the same screen', () => {
    expect([mapGuestElement(guestTree('idb-guest-login.json'))]).toStrictEqual(
      parseIdbHierarchy(fixture('idb-describe-all-login-axbridge.json')),
    );
  });

  it('maps a tree deeper than the XCTest snapshot limit in full', () => {
    const button = {
      XC_kAXXCAttributeAutomationType: 9,
      XC_kAXXCAttributeIdentifier: 'wallet-buy-button',
      XC_kAXXCAttributeLabel: 'Buy',
      XC_kAXXCAttributeFrame: { X: 16, Y: 242, Width: 87, Height: 73 },
    };
    const tree = Array.from({ length: 63 }).reduce<Record<string, unknown>>(
      (child) => ({
        XC_kAXXCAttributeElementType: 'RCTViewComponentView',
        XC_kAXXCAttributeChildren: [child],
      }),
      button,
    );

    const root = mapGuestElement(tree);

    expect(depth(root)).toBe(64);
    expect(
      findElement([root], { identifier: 'wallet-buy-button' }),
    ).toStrictEqual({
      type: 'Button',
      label: 'Buy',
      value: undefined,
      identifier: 'wallet-buy-button',
      frame: { x: 16, y: 242, width: 87, height: 73 },
      enabled: true,
      children: undefined,
    });
  });

  it.each([
    [9, 'RCTViewComponentView', 'Button'],
    [19, 'UIKeyboardAutomatic', 'Keyboard'],
    [0, 'RCTViewComponentView', 'RCTViewComponentView'],
    [0, undefined, 'Any'],
    [999, 'SomeView', 'SomeView'],
    [undefined, undefined, 'Unknown'],
  ])(
    'names AutomationType %s with class %s as %s',
    (automationType, className, type) => {
      expect(
        mapGuestElement({
          XC_kAXXCAttributeAutomationType: automationType,
          XC_kAXXCAttributeElementType: className,
        }),
      ).toStrictEqual({
        type,
        label: undefined,
        value: undefined,
        identifier: undefined,
        frame: { x: 0, y: 0, width: 0, height: 0 },
        enabled: true,
        children: undefined,
      });
    },
  );

  it('reads text attributes that are not strings as strings', () => {
    const element = mapGuestElement({
      XC_kAXXCAttributeAutomationType: 40,
      XC_kAXXCAttributeIdentifier: 42,
      XC_kAXXCAttributeLabel: null,
      XC_kAXXCAttributeValue: 1,
    });

    expect(element).toMatchObject({
      type: 'Switch',
      identifier: '42',
      label: undefined,
      value: '1',
    });
    expect(findElement([element], { text: '1' })).toBe(element);
  });
});

describe('demangleClassName', () => {
  it.each([
    [
      '_TtC13EXDevLauncherP33_867A144D7C8F5D750D0BFA9E58EDAFE322DevLauncherWrapperView',
      'DevLauncherWrapperView',
    ],
    [
      '_TtGC5UIKitP10$1c5774cd822FloatingBarHostingViewVS_20FloatingBarContainer_',
      'FloatingBarHostingView',
    ],
    [
      '_TtGC7SwiftUI14_UIHostingViewV9EXDevMenu14DevMenuFABView_',
      '_UIHostingView',
    ],
    [
      '_TtCC5UIKit20_UITabBarPlatterViewP33_022AA364308030F4627162921FD6D31A11ContentView',
      'ContentView',
    ],
    ['RCTViewComponentView', 'RCTViewComponentView'],
    ['_TtX', '_TtX'],
  ])('reads %s as %s', (name, className) => {
    expect(demangleClassName(name)).toBe(className);
  });
});
