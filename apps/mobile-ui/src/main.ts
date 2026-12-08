import '@unocss/reset/tailwind.css';
import 'virtual:uno.css';
import '@/shared/styles/theme.scss';
import '@/shared/styles/primitives.scss';
import { createPinia } from 'pinia';
import { createApp } from 'vue';

import App from './App.vue';

const app = createApp(App);
app.use(createPinia());
app.mount('#root');
