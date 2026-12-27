import { DomainConfigService } from '@common/config/domain.config';
import {
  MCP_PERSONAL_DATA_SCOPE,
  MCP_PROPOSE_SCOPE,
  MCP_READ_SCOPE,
} from '../mcp.constants';
import { McpSettingsService } from '../settings/mcp-settings.service';

/** Lo que se puede autorizar; cada conexión recibe solo lo que eligió la persona. */
export const MCP_OAUTH_SCOPES = [
  MCP_READ_SCOPE,
  MCP_PERSONAL_DATA_SCOPE,
  MCP_PROPOSE_SCOPE,
] as const;

const RESOURCE_METADATA = '/.well-known/oauth-protected-resource';
/** La segunda es la que busca un programa que solo conoce `/api/mcp`. */
export const RESOURCE_METADATA_PATHS = [
  RESOURCE_METADATA,
  `${RESOURCE_METADATA}/api/mcp`,
];

/** Ruta de la API donde la persona decide; ahí llega la cookie de la solicitud. */
export const AUTHORIZATIONS_PATH = 'ai-connections/authorizations';

export const oauthIssuer = (): string =>
  `https://api.${DomainConfigService.getBaseDomain()}`;

export const approvalUrl = (uid: string): string =>
  `https://${DomainConfigService.getBaseDomain()}/auth/conectar-ia/${uid}`;

/** Le dice al programa de IA dónde iniciar sesión. */
export function mcpAuthenticateHeader(presented: boolean): string {
  const parts = [
    ...(presented ? ['error="invalid_token"'] : []),
    `resource_metadata="${oauthIssuer()}${RESOURCE_METADATA_PATHS[1]}"`,
    `scope="${MCP_READ_SCOPE}"`,
  ];
  return `Bearer ${parts.join(', ')}`;
}

export const resourceMetadata = () => ({
  resource: McpSettingsService.endpoint(),
  authorization_servers: [oauthIssuer()],
  scopes_supported: [...MCP_OAUTH_SCOPES],
  bearer_methods_supported: ['header'],
  resource_name: 'Vendix',
});
