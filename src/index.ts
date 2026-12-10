import { AppWrapperRoute, defineWebApplication } from '@ownclouders/web-pkg'
import { useGettext } from 'vue3-gettext'
import ProcreateViewer from './App.vue'
import translations from '../l10n/translations.json'

const applicationId = 'procreate-viewer'

export default defineWebApplication({
  setup() {
    const { $gettext } = useGettext()

    const routes = [
      {
        name: applicationId,
        path: '/:driveAliasAndItem(.*)?',
        component: AppWrapperRoute(ProcreateViewer, {
          applicationId,
          // .procreate files are zips; hand the viewer the raw bytes
          fileContentOptions: { responseType: 'arraybuffer' }
        }),
        meta: {
          authContext: 'hybrid',
          title: $gettext('Procreate Viewer'),
          patchCleanPath: true
        }
      }
    ]

    const appInfo = {
      name: $gettext('Procreate Viewer'),
      id: applicationId,
      icon: 'brush',
      iconFillType: 'line' as const,
      defaultExtension: 'procreate',
      extensions: [
        {
          extension: 'procreate',
          routeName: applicationId,
          label: () => $gettext('Open in Procreate Viewer')
        }
      ]
    }

    return {
      appInfo,
      routes,
      translations
    }
  }
})
