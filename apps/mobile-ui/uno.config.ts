import { icons } from '@iconify-json/mingcute';
import { defineConfig, presetIcons, presetWind4 } from 'unocss';

export default defineConfig({
  presets: [
    presetWind4({
      preflights: {
        theme: true
      }
    }),
    presetIcons({
      scale: 1,
      extraProperties: {
        display: 'inline-block',
        width: '1em',
        height: '1em',
        'vertical-align': 'middle',
        'flex-shrink': '0'
      },
      collections: {
        mingcute: () => icons
      }
    })
  ]
});
