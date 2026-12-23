import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import {
  CHANNEL_ROSE_CENTER,
  CHANNEL_ROSE_RADIUS,
  CHANNEL_ROSE_SHORT_MEDIA,
} from './channel-rose-layout.util';

interface PieLayout {
  cx: number;
  cy: number;
  r: number;
}
interface ChartInternals {
  getModel(): {
    getSeriesByIndex(i: number): {
      getData(): { count(): number; getItemLayout(i: number): PieLayout };
    };
  };
}

/** Misma forma que `updateChannelChart` del panel, con tres canales. */
const option = (): EChartsOption => ({
  legend: { bottom: 0, left: 'center', textStyle: { fontSize: 10 }, itemWidth: 12, itemHeight: 12 },
  media: CHANNEL_ROSE_SHORT_MEDIA,
  animation: false,
  series: [
    {
      type: 'pie',
      roseType: 'area',
      radius: CHANNEL_ROSE_RADIUS,
      center: CHANNEL_ROSE_CENTER,
      data: [
        { name: 'POS', value: 800 },
        { name: 'Tienda en línea', value: 300 },
        { name: 'WhatsApp', value: 120 },
      ],
    },
  ],
});

describe('Rosa de «Ventas por Canal»', () => {
  let host: HTMLDivElement;
  let chart: echarts.ECharts;

  const render = (width: number, height: number) => {
    host = document.createElement('div');
    host.style.cssText = `width:${width}px;height:${height}px`;
    document.body.appendChild(host);
    chart = echarts.init(host);
    chart.setOption(option());
    return layout();
  };

  const layout = () => {
    const data = (chart as unknown as ChartInternals).getModel().getSeriesByIndex(0).getData();
    const layouts = Array.from({ length: data.count() }, (_, i) => data.getItemLayout(i));
    const { cx, cy } = layouts[0];
    return { cx, cy, r: Math.max(...layouts.map((l) => l.r)) };
  };

  afterEach(() => {
    chart?.dispose();
    host?.remove();
  });

  for (const height of [140, 200, 260]) {
    it(`celular (330×${height}): cabe entera sobre la leyenda`, () => {
      const { cy, r } = render(330, height);
      expect(cy - r).withContext('arriba').toBeGreaterThanOrEqual(6);
      expect(cy + r).withContext('sobre la leyenda').toBeLessThanOrEqual(height - 18);
      expect(r).withContext('legible').toBeGreaterThanOrEqual(40);
    });
  }

  it('computador (380×320 y más): conserva el radio de siempre', () => {
    for (const height of [320, 400]) {
      const { cy, r } = render(380, height);
      expect(r).toBe(110);
      expect(cy).toBeCloseTo(height * 0.45, 0);
      chart.dispose();
      host.remove();
    }
  });

  it('de bajo a alto (rotación a «Bitácora» y vuelta): recupera el radio de computador', () => {
    const short = render(380, 200);
    expect(short.r).withContext('regla corta aplicada').toBeLessThan(110);
    host.style.height = '400px';
    chart.resize();
    const { cy, r } = layout();
    expect(r).toBe(110);
    expect(cy).toBeCloseTo(400 * 0.45, 0);
  });
});
