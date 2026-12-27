/** Foto de prueba con detalle, para que pese como una real. */
export async function photoFile(
  width: number, height: number, type = 'image/jpeg', name = 'foto.jpg', transparent = false,
): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  for (let x = transparent ? width / 2 : 0; x < width; x += 20) {
    for (let y = 0; y < height; y += 20) {
      ctx.fillStyle = `rgb(${(x * 7 + y) % 255},${(y * 5) % 255},${(x * y) % 255})`;
      ctx.fillRect(x, y, 20, 20);
    }
  }
  if (transparent) {
    // Ruido en el lado visible: un PNG de bloques planos ya pesa casi nada.
    const side = ctx.getImageData(width / 2, 0, width / 2, height);
    for (let i = 0; i < side.data.length; i++) {
      if (i % 4 !== 3) side.data[i] = Math.random() * 255;
    }
    ctx.putImageData(side, width / 2, 0);
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.95));
  return new File([blob as Blob], name, { type });
}
