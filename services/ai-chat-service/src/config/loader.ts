import * as fs from 'fs';
import * as path from 'path';
import { Config, ResolvedConfig } from './schema.js';
import { resolveConfig, ResolveResult } from './resolver.js';
import { createWorkerLogger } from '../services/logger.js';
import {
  buildGatewayMcpUrl,
  GATEWAY_MCP_SERVER_NAME,
  loadGatewayUrlFromEnv,
} from './service-config.js';

const logger = createWorkerLogger('config-loader');

export interface LoadResult {
  config: ResolvedConfig | null;
  result: ResolveResult;
  configPath: string;
}

export interface RawLoadResult {
  config: Config | null;
  configPath: string;
  errors: string[];
}

function candidatePaths(configPath?: string): string[] {
  const searchPaths = configPath
    ? [configPath]
    : [
        'config/config.json',
        '../config/config.json',
        '../../config/config.json',
        'nebula-link-evo/config/config.json',
      ];
  return searchPaths.map((candidate) => path.resolve(candidate));
}

/** Read the deployment template for first-run import. Runtime-owned entries are added at startup. */
export function loadConfigTemplate(configPath?: string): RawLoadResult {
  const errors: string[] = [];
  for (const absolutePath of candidatePaths(configPath)) {
    if (!fs.existsSync(absolutePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(absolutePath, 'utf-8')) as Config;
      return { config: parsed, configPath: absolutePath, errors };
    } catch {
      // JSON parser messages may contain fragments of the original credentials.
      errors.push(`Invalid or unreadable configuration at ${absolutePath}`);
    }
  }
  if (errors.length === 0) errors.push('Config file not found');
  return { config: null, configPath: '', errors };
}

export function loadConfig(configPath?: string, gatewayUrl = loadGatewayUrlFromEnv()): LoadResult {
  let foundPath: string | null = null;
  let resolvedConfig: ResolvedConfig | null = null;
  let lastResolveResult: ResolveResult | null = null;

  for (const absolutePath of candidatePaths(configPath)) {
    if (fs.existsSync(absolutePath)) {
      try {
        const content = fs.readFileSync(absolutePath, 'utf-8');
        const parsedConfig = JSON.parse(content) as Config;
        const resolveResult = resolveConfig(parsedConfig);
        if (resolveResult.result.success) {
          resolvedConfig = withRequiredGateway(resolveResult.config, gatewayUrl);
          lastResolveResult = resolveResult.result;
          foundPath = absolutePath;
          break;
        } else {
          lastResolveResult = resolveResult.result;
        }
      } catch {
        logger.warn({ path: absolutePath }, 'Failed to parse config');
      }
    }
  }

  if (!resolvedConfig || !foundPath) {
    return {
      config: null,
      result: {
        success: false,
        errors: ['Config file not found or invalid'],
        warnings: [],
      },
      configPath: '',
    };
  }

  return {
    config: resolvedConfig,
    result: lastResolveResult ?? { success: true, errors: [], warnings: [] },
    configPath: foundPath,
  };
}

export function withRequiredGateway<T extends Pick<Config, 'mcp'>>(
  config: T,
  gatewayUrl: string
): T {
  if (Object.prototype.hasOwnProperty.call(config.mcp.servers, GATEWAY_MCP_SERVER_NAME)) {
    throw new Error(`MCP server name '${GATEWAY_MCP_SERVER_NAME}' is reserved for proxy-adapter`);
  }

  const url = buildGatewayMcpUrl(gatewayUrl);
  logger.info(
    { serverName: GATEWAY_MCP_SERVER_NAME, url },
    'Registering required proxy gateway MCP server'
  );

  return {
    ...config,
    mcp: {
      ...config.mcp,
      enabled: true,
      servers: {
        ...config.mcp.servers,
        [GATEWAY_MCP_SERVER_NAME]: {
          enabled: true,
          command: '',
          args: [],
          env: {},
          url,
        },
      },
    },
  } as T;
}
