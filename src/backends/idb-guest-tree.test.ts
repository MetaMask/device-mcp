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

/**
 * The deepest root-to-leaf path of wallet home (64 levels), nested back into
 * a tree.
 *
 * @returns The guest tree.
 */
const walletHomePath = (): Record<string, unknown> =>
  (
    JSON.parse(fixture('idb-guest-wallet-home-path.json')) as {
      path: Record<string, unknown>[];
    }
  ).path.reduceRight((child, node) => ({
    ...node,
    XC_kAXXCAttributeChildren: [child],
  }));

describe('mapGuestElement', () => {
  it('maps the guest read of a screen like idb axbridge maps the same screen', () => {
    expect([mapGuestElement(guestTree('idb-guest-login.json'))]).toStrictEqual(
      parseIdbHierarchy(fixture('idb-describe-all-login-axbridge.json')),
    );
  });

  it('maps a tree deeper than the XCTest snapshot limit in full', () => {
    const root = mapGuestElement(walletHomePath());

    expect(depth(root)).toBe(64);
    expect(
      findElement([root], { identifier: 'wallet-buy-button' }),
    ).toMatchObject({ label: 'Buy', frame: { x: 16, y: 242 } });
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
