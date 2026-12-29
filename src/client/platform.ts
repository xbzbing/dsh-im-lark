/**
 * 面板的宿主共享模块与渲染原语。
 *
 * 打包产物是单文件（`lib/client.js`），只有 React 由宿主的模块表通过 `require`
 * 注入；没有 JSX（tsconfig 未开 `jsx`），统一 `createElement`。
 */

import * as React from 'react';

export const { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } = React;

export const h = React.createElement as unknown as (type: any, props?: any, ...children: any[]) => any;
