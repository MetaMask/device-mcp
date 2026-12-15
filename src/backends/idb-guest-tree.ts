import type { UIElement } from './types.js';

const ATTRIBUTE = 'XC_kAXXCAttribute';

/**
 * `XCUIElementType` raw values to names, in Apple's order (as idb's
 * `AXRoleVocabulary.elementTypeNames`).
 */
const ELEMENT_TYPES = [
  'Any',
  'Other',
  'Application',
  'Group',
  'Window',
  'Sheet',
  'Drawer',
  'Alert',
  'Dialog',
  'Button',
  'RadioButton',
  'RadioGroup',
  'CheckBox',
  'DisclosureTriangle',
  'PopUpButton',
  'ComboBox',
  'MenuButton',
  'ToolbarButton',
  'Popover',
  'Keyboard',
  'Key',
  'NavigationBar',
  'TabBar',
  'TabGroup',
  'Toolbar',
  'StatusBar',
  'Table',
  'TableRow',
  'TableColumn',
  'Outline',
  'OutlineRow',
  'Browser',
  'CollectionView',
  'Slider',
  'PageIndicator',
  'ProgressIndicator',
  'ActivityIndicator',
  'SegmentedControl',
  'Picker',
  'PickerWheel',
  'Switch',
  'Toggle',
  'Link',
  'Image',
  'Icon',
  'SearchField',
  'ScrollView',
  'ScrollBar',
  'StaticText',
  'TextField',
  'SecureTextField',
  'DatePicker',
  'TextView',
  'Menu',
  'MenuItem',
  'MenuBar',
  'MenuBarItem',
  'Map',
  'WebView',
  'IncrementArrow',
  'DecrementArrow',
  'Timeline',
  'RatingIndicator',
  'ValueIndicator',
  'SplitGroup',
  'Splitter',
  'RelevanceIndicator',
  'ColorWell',
  'HelpTag',
  'Matte',
  'DockItem',
  'Ruler',
  'RulerMarker',
  'Grid',
  'LevelIndicator',
  'Cell',
  'LayoutArea',
  'LayoutItem',
  'Handle',
  'Stepper',
  'Tab',
  'TouchBar',
  'StatusItem',
];

/**
 * The class name in a legacy-mangled Swift class name (`_Tt…`), as idb's
 * `SwiftClassNameDemangler` reads it; other names are returned unchanged.
 *
 * @param name - The class name the guest reports.
 * @returns The readable class name.
 */
export function demangleClassName(name: string): string {
  if (!name.startsWith('_Tt')) {
    return name;
  }
  // Run-length segments: a one- or two-digit length, then that many characters.
  const segments: string[] = [];
  const digit = /[0-9]/u;
  let index = 0;
  for (let passes = 0; index < name.length && passes < 20; ) {
    if (!digit.test(name[index])) {
      index += 1;
      continue;
    }
    passes += 1;
    let length = Number(name[index]);
    let cursor = index + 1;
    if (length > 0 && digit.test(name[cursor] ?? '')) {
      length = length * 10 + Number(name[cursor]);
      cursor += 1;
    }
    if (length > 0 && cursor + length <= name.length) {
      segments.push(name.slice(cursor, cursor + length));
    }
    index = cursor + length;
  }
  if (segments.length === 0) {
    return name;
  }
  // A generic class mangles as GC<module><class><arguments>; private-context
  // discriminators come before the class they scope.
  const genericClass = name.startsWith('_TtGC')
    ? segments
        .slice(1)
        .find(
          (segment) =>
            !segment.startsWith('$') && !/^_[0-9A-Fa-f]{32}$/u.test(segment),
        )
    : undefined;
  return genericClass ?? (segments.at(-1) as string);
}

/**
 * Map one node of the idb companion's guest reader (`SimulatorFrameworkBridge-iOS
 * accessibility describe`) to a `UIElement`, as `mapIdbElement` maps idb's
 * axbridge read of the same node.
 *
 * @param node - The guest node.
 * @returns The mapped element.
 */
export function mapGuestElement(node: Record<string, unknown>): UIElement {
  const frame = node[`${ATTRIBUTE}Frame`] as
    | Partial<Record<'X' | 'Y' | 'Width' | 'Height', number>>
    | undefined;
  const children = node[`${ATTRIBUTE}Children`] as
    | Record<string, unknown>[]
    | undefined;

  return {
    type: guestType(node),
    label: text(node[`${ATTRIBUTE}Label`]),
    value: text(node[`${ATTRIBUTE}Value`]),
    identifier: text(node[`${ATTRIBUTE}Identifier`]),
    frame: {
      x: frame?.X ?? 0,
      y: frame?.Y ?? 0,
      width: frame?.Width ?? 0,
      height: frame?.Height ?? 0,
    },
    enabled: true,
    children:
      Array.isArray(children) && children.length > 0
        ? children.map(mapGuestElement)
        : undefined,
  };
}

/**
 * A text attribute of a guest node as a string. The guest prints raw JSON,
 * so a value such as a switch state or a slider position can be a number or
 * a boolean; element queries match text with string methods.
 *
 * @param attribute - The attribute value.
 * @returns The string, or undefined when the attribute is absent or null.
 */
function text(attribute: unknown): string | undefined {
  if (attribute === undefined || attribute === null) {
    return undefined;
  }
  return typeof attribute === 'string' ? attribute : JSON.stringify(attribute);
}

/**
 * The element type of a guest node: the `XCUIElementType` name, or the class
 * name when the type is `Any`.
 *
 * @param node - The guest node.
 * @returns The type name.
 */
function guestType(node: Record<string, unknown>): string {
  const automationType =
    ELEMENT_TYPES[node[`${ATTRIBUTE}AutomationType`] as number];
  if (automationType && automationType !== 'Any') {
    return automationType;
  }
  const className = node[`${ATTRIBUTE}ElementType`];
  if (typeof className === 'string') {
    return demangleClassName(className);
  }
  return automationType ?? 'Unknown';
}
