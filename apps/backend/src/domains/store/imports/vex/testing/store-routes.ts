/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import { readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, relative } from 'node:path';
import { RequestMethod } from '@nestjs/common';
import { INTERCEPTORS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import * as ts from 'typescript';
import { isMultipart } from '../../../../../ai-engine/tools/bridge/api-catalog.service';
import * as guard from '../agent-import.guard';
import * as rows from '../agent-import-rows.interceptor';

/**
 * Every route of the API with the metadata Nest really reads (u5-12b). Each
 * controller file is compiled and evaluated on its own: the Nest decorators,
 * multer and the marks of the importer are the real ones; everything else
 * (services, DTOs, guards) is a stand-in, so no module of the app is loaded.
 */
export interface StoreRoute {
  /** `POST store/products/bulk/upload` */
  route: string;
  method: string;
  path: string;
  /** `<file under src>#<Controller>.<handler>`, like `scanBulkEndpointCandidates`. */
  key: string;
  multipart: boolean;
  meta: guard.AgentImportGuardMeta | undefined;
  /** Counts the rows of the conversation (`rows` routes). */
  reservesRows: boolean;
}

export interface ControllerSource {
  file: string;
  text: string;
}

export const SRC = join(__dirname, '../../../../..');

/** Every controller of the API, as it is on disk. */
export function controllerSources(): ControllerSource[] {
  return readdirSync(SRC, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.controller.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }));
}

/** Shows up in a path that was built with something this reader does not load. */
export const UNKNOWN = '«sin resolver»';

const standIns = new WeakSet<object>();

/** `@Something` on a class or a member, against `Something(Dto)`, which returns the decorator. */
const isDecoratorCall = ([target, member]: unknown[]): boolean =>
  target !== null &&
  ['object', 'function'].includes(typeof target) &&
  !standIns.has(target as object) &&
  (typeof target === 'function' || typeof member === 'string' || typeof member === 'symbol');

/** Swagger helpers that take a class and return another one. */
const MAPPED_TYPE = /^(Partial|Pick|Omit|Intersection)Type$/;

/** Class, function, constant and decorator at once. A list (`TYPES.map(…)`) is an empty one. */
function standIn(name = ''): any {
  const proxy = new Proxy(class {}, {
    get: (target, key) => {
      if (key === 'prototype') return target.prototype;
      if (key === '__esModule') return true;
      if (key === Symbol.toPrimitive) return () => UNKNOWN;
      if (key === Symbol.iterator) return () => [][Symbol.iterator]();
      return typeof key === 'symbol' ? undefined : standIn(key);
    },
    construct: () => standIn(),
    apply: (_target, _self, args) => (name === 'map' ? [] : !MAPPED_TYPE.test(name) && isDecoratorCall(args) ? undefined : standIn()),
  });
  standIns.add(proxy);
  return proxy;
}

/** Swagger only documents, and reads the enums that stand in here. */
const REAL = /^(@nestjs\/(?!swagger)|multer$|rxjs|class-validator$|class-transformer$|reflect-metadata$)/;

function load(name: string): unknown {
  if (name.endsWith('/imports/vex/agent-import.guard')) return guard;
  if (name.endsWith('/imports/vex/agent-import-rows.interceptor')) return rows;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return REAL.test(name) || isBuiltin(name) ? require(name) : standIn();
}

const joined = (...parts: string[]): string => parts.flatMap((part) => part.split('/')).filter(Boolean).join('/');
const listOf = (value: unknown): string[] => (Array.isArray(value) ? value : [value ?? '']).map(String);

export function routesOf(sources: readonly ControllerSource[]): StoreRoute[] {
  const reflector = new Reflector();
  return sources.flatMap(({ file, text }) => {
    const { outputText } = ts.transpileModule(text, {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true, useDefineForClassFields: false },
    });
    const exports: Record<string, any> = {};
    // Files named from inside `imports/` reach the marks by a shorter path.
    const resolve = (name: string) => load(name.startsWith('.') ? join('/', file, '..', name) : name);
    new Function('require', 'exports', 'module', outputText)(resolve, exports, { exports });
    return Object.values(exports).flatMap((controller) => {
      const base = typeof controller === 'function' ? Reflect.getMetadata(PATH_METADATA, controller) : undefined;
      if (base === undefined) return [];
      return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
        const handler = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value;
        const verb = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
        if (verb === undefined) return [];
        const method = RequestMethod[verb];
        return listOf(base).flatMap((prefix) =>
          listOf(Reflect.getMetadata(PATH_METADATA, handler)).map((own): StoreRoute => {
            const path = joined(prefix, own);
            return {
              route: `${method} ${path}`,
              method,
              path,
              key: `${file}#${controller.name}.${name}`,
              multipart: isMultipart(reflector, handler, controller),
              meta: Reflect.getMetadata(guard.AGENT_IMPORT_GUARD_KEY, handler),
              reservesRows: (Reflect.getMetadata(INTERCEPTORS_METADATA, handler) ?? []).includes(rows.AgentImportRowsInterceptor),
            };
          }),
        );
      });
    });
  });
}
