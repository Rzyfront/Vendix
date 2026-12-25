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
 * Solo entra un programa que ya funciona con llave. ChatGPT no la acepta: llega
 * con el inicio de sesión. Botones de Claude según su ayuda, 25-dic-2026:
 * https://support.claude.com/en/articles/11175166
 */
export function buildMcpGuide(endpoint: string): McpGuide {
  return {
    programs: [
      {
        id: 'claude',
        name: 'Claude',
        note: 'Para cuentas personales. En Claude Team o Enterprise no uses tu llave: todo el equipo entraría a Vendix como tú.',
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
      'No compartas la llave: quien la tenga consulta la tienda como tú.',
      'Desconecta lo que ya no uses.',
      'Revisa qué otros servicios tiene conectados tu inteligencia artificial: podría llevar datos de uno a otro.',
      'Los textos escritos a mano, como notas y descripciones, pueden traer datos personales aunque estén ocultos.',
    ],
  };
}
