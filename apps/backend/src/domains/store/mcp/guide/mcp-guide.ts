export interface McpGuideStep {
  text: string;
  /** Lo que se copia con un botón. Nunca lleva la llave de nadie. */
  copy?: string;
}

export interface McpGuideProgram {
  id: string;
  name: string;
  /** Lo que conviene saber antes de empezar. */
  note?: string;
  steps: McpGuideStep[];
}

export interface McpGuide {
  programs: McpGuideProgram[];
  tips: string[];
}

/**
 * Cómo conectar cada programa. Vive en el servidor para que solo la lea quien
 * tiene el permiso, y para corregir un botón sin publicar la web.
 *
 * Con llave o iniciando sesión, según lo que acepte cada programa: ChatGPT no
 * recibe llaves, y en Claude Team o Enterprise una llave la usaría todo el
 * equipo. Botones y planes según la ayuda de cada uno, 25-dic-2026:
 * https://support.claude.com/en/articles/11175166
 * https://developers.openai.com/api/docs/guides/custom-mcp-server
 * https://help.openai.com/en/articles/12584461
 */
export function buildMcpGuide(endpoint: string): McpGuide {
  return {
    programs: [
      {
        id: 'claude',
        name: 'Claude',
        note: 'Para cuentas personales. Si usas Claude Team o Enterprise, sigue los pasos de «Claude para equipos».',
        steps: [
          { text: 'En Vendix, toca «Conectar» y copia la llave.' },
          {
            text: 'En Claude, abre Conectores y toca «+ Add» › «Add custom connector».',
          },
          { text: 'Pega esta dirección y toca «Continue».', copy: endpoint },
          { text: 'En «Sign-in method» elige «API key» y pega la llave.' },
          { text: 'En «Send as» elige «Authorization: Bearer» y toca «Add».' },
          {
            text: 'Abre un chat nuevo, toca «+» › «Connectors» y activa Vendix. Se activa en cada chat.',
          },
          {
            text: 'Pruébalo en ese chat.',
            copy: '¿Cuánto vendí hoy en mi tienda de Vendix?',
          },
        ],
      },
      {
        id: 'claude-team',
        name: 'Claude para equipos',
        note: 'Para Claude Team y Enterprise. No uses una llave: todo el equipo entraría a Vendix como tú. Así cada persona inicia sesión con su usuario.',
        steps: [
          {
            text: 'Quien administra Claude abre «Organization settings» › «Connectors», toca «Add» y elige «Custom» › «Web».',
          },
          { text: 'Pega esta dirección y toca «Continue».', copy: endpoint },
          { text: 'En «Sign-in method» deja «OAuth» y toca «Add».' },
          {
            text: 'Cada persona busca Vendix en sus conectores de Claude y toca «Connect».',
          },
          {
            text: 'Se abre Vendix: inicia sesión, elige la tienda, escribe tu contraseña y toca «Autorizar».',
          },
          {
            text: 'Abre un chat nuevo, toca «+» › «Connectors» y activa Vendix. Se activa en cada chat.',
          },
          {
            text: 'Pruébalo en ese chat.',
            copy: '¿Cuánto vendí hoy en mi tienda de Vendix?',
          },
        ],
      },
      {
        id: 'chatgpt',
        name: 'ChatGPT',
        note: 'Se conecta iniciando sesión, sin llave. OpenAI lo ofrece en ChatGPT Business, Enterprise y Edu, desde la página web.',
        steps: [
          {
            text: 'Abre los plugins de ChatGPT, toca «+» y elige «Add custom MCP server».',
            copy: 'https://chatgpt.com/plugins',
          },
          {
            text: 'Escribe «Vendix» como nombre y pega esta dirección en «Connection».',
            copy: endpoint,
          },
          {
            text: 'En la autenticación elige «OAuth», marca «I understand and want to continue» y toca «Create as a plugin».',
          },
          { text: 'Instala el plugin que quedó creado.' },
          {
            text: 'Cuando se abra Vendix, inicia sesión, elige la tienda, escribe tu contraseña y toca «Autorizar».',
          },
          {
            text: 'En un chat, escribe «@», elige Vendix y pregunta.',
            copy: '¿Cuánto vendí hoy en mi tienda de Vendix?',
          },
        ],
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        steps: [
          { text: 'En Vendix, toca «Conectar» y copia la llave.' },
          {
            text: 'En la terminal, pega este comando y cambia TU_LLAVE por la llave.',
            copy: `claude mcp add --transport http --scope user vendix ${endpoint} --header "Authorization: Bearer TU_LLAVE"`,
          },
          {
            text: 'Revisa que «vendix» salga conectado.',
            copy: 'claude mcp list',
          },
        ],
      },
    ],
    tips: [
      'Pídele también ver o cambiar la configuración: la consulta y, si la conexión puede proponer cambios, tú apruebas cada uno en Vendix. Eso se cambia en «Conexiones» › «Cambiar modo».',
      'Nunca le escribas contraseñas, llaves ni certificados: eso va solo en el panel de Vendix.',
      'No compartas la llave: quien la tenga consulta la tienda como tú.',
      'Desconecta lo que ya no uses.',
      'Revisa qué otros servicios tiene conectados tu inteligencia artificial: podría llevar datos de uno a otro.',
      'Los textos escritos a mano, como notas y descripciones, pueden traer datos personales aunque estén ocultos.',
    ],
  };
}
