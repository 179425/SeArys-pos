import { defineConfig } from 'vite';

// base: '' genera rutas relativas, así el build funciona tanto en la raíz de un
// dominio como en una subcarpeta (p. ej. https://usuario.github.io/repositorio/).
export default defineConfig({
  base: '',
  build: {
    outDir: 'dist'
  }
});
