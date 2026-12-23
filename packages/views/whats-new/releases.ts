import { Coins, Table2, type IconComponent } from "@multica/ui/icons";
import type { SupportedLocale } from "@multica/core/i18n";
import type { WorkspacePaths } from "@multica/core/paths";
import type { ReleaseStamp } from "@multica/core/whats-new";
import { COLLECTIONS_HERO, type WhatsNewHero } from "./heroes";

export interface HighlightCopy {
  title: string;
  /** How to use it, in one or two sentences — not what changed internally. */
  body: string;
}

export type HighlightAction =
  | { kind: "command-palette" }
  | { kind: "route"; to: (paths: WorkspacePaths) => string }
  | { kind: "external"; href: string };

export interface WhatsNewHighlight {
  /** Stable within its release; used as the React key and in tests. */
  id: string;
  icon: IconComponent;
  /** English is required; a missing locale falls back to it. */
  copy: { en: HighlightCopy } & Partial<Record<SupportedLocale, HighlightCopy>>;
  action?: HighlightAction;
  /** Puts the highlight in the What's new deck; highlights without one stay in the panel. */
  hero?: WhatsNewHero;
}

export interface WhatsNewRelease extends ReleaseStamp {
  highlights: WhatsNewHighlight[];
}

export const WHATS_NEW_DECK_SINCE = "0.9.12";

export const WHATS_NEW_RELEASES: WhatsNewRelease[] = [
  {
    version: "0.10.2", date: "2026-12-23",
    highlights: [{ id: "document-editing-updates", icon: Table2, hero: COLLECTIONS_HERO, copy: {
      en: { title: "Document editing updates", body: "What's new now includes the document editing features released in v0.10.1. Open a document to arrange content in columns and add native tables with formulas." },
      "zh-Hans": { title: "文档编辑功能更新", body: "新功能面板已补齐 v0.10.1 的文档编辑更新说明。打开文档，即可使用分栏布局、原生表格和表格公式。" },
      "zh-Hant": { title: "文件編輯功能更新", body: "新功能面板已補齊 v0.10.1 的文件編輯更新說明。開啟文件，即可使用分欄版面配置、原生表格和表格公式。" },
      fr: { title: "Nouveautés de l’éditeur de documents", body: "Le panneau des nouveautés inclut désormais les fonctions d’édition de documents de la v0.10.1. Ouvrez un document pour organiser le contenu en colonnes et ajouter des tableaux natifs avec des formules." },
      es: { title: "Novedades del editor de documentos", body: "El panel de novedades ya incluye las funciones de edición de documentos de la v0.10.1. Abra un documento para organizar el contenido en columnas y añadir tablas nativas con fórmulas." },
      ja: { title: "ドキュメント編集機能の更新", body: "新機能パネルに v0.10.1 のドキュメント編集機能の説明を追加しました。ドキュメントを開くと、段組みレイアウトや数式付きのネイティブテーブルを利用できます。" },
      ko: { title: "문서 편집 기능 업데이트", body: "새로운 기능 패널에 v0.10.1의 문서 편집 기능 안내를 추가했습니다. 문서를 열어 내용을 단으로 배치하고 수식이 포함된 기본 표를 추가하세요." },
      ru: { title: "Обновления редактора документов", body: "В панели новинок теперь описаны функции редактирования документов из v0.10.1. Откройте документ, чтобы разместить содержимое в колонках и добавить встроенные таблицы с формулами." },
    }}],
  },
  { version: "0.9.13", date: "2026-12-03", highlights: [{ id: "visible-option-grouping", icon: Table2, hero: COLLECTIONS_HERO, copy: {
    en: { title: "Grouping setting stays in view", body: "Open Group, choose a multi-select field, and enable Group by individual options at the bottom of the menu. The switch stays visible while you scroll the fields." },
    "zh-Hans": { title: "分组开关始终可见", body: "打开分组，选择多选字段，在菜单底部开启“按单个选项分组”。滚动字段列表时，开关始终可见。" },
    "zh-Hant": { title: "分組開關保持可見", body: "開啟分組，選擇多選欄位，在選單底部開啟「依個別選項分組」。捲動欄位清單時，開關保持可見。" },
    fr: { title: "Le réglage de regroupement reste visible", body: "Ouvrez Grouper, choisissez un champ à choix multiples et activez le regroupement par option en bas du menu. Ce réglage reste visible pendant le défilement des champs." },
    es: { title: "El ajuste de agrupación permanece visible", body: "Abra el menú de agrupación, elija un campo de selección múltiple y active la agrupación por opción al pie del menú. El ajuste permanece visible al desplazarse por los campos." },
    ja: { title: "グループ化の設定を常に表示", body: "グループで複数選択フィールドを選び、メニュー下部で選択肢ごとのグループ化を有効にします。フィールド一覧をスクロールしても設定は表示されたままです。" },
    ko: { title: "그룹화 설정을 항상 표시", body: "그룹에서 다중 선택 필드를 고르고 메뉴 하단에서 각 옵션별 그룹화를 켜세요. 필드 목록을 스크롤해도 설정이 계속 표시됩니다." },
    ru: { title: "Настройка группировки всегда видна", body: "Откройте меню группировки, выберите поле множественного выбора и включите группировку по отдельным вариантам внизу меню. Настройка остаётся видимой при прокрутке полей." },
  }}] },
  { version: "0.9.12", date: "2026-12-03", highlights: [{ id: "individual-option-grouping", icon: Table2, hero: COLLECTIONS_HERO, copy: {
  "en": {
    "title": "Group records by each option",
    "body": "In Group, choose a multi-select field and enable Group by individual options. A record appears in every selected option group, with edits synced across table and board views. Overall totals count each record once."
  },
  "zh-Hans": {
    "title": "按单个选项分组",
    "body": "在分组中选择多选字段，开启“按单个选项分组”。同一记录会出现在各个已选项的组中，表格和看板中的修改保持同步，整体统计按记录去重。"
  },
  "zh-Hant": {
    "title": "按單個選項分組",
    "body": "在分組中選擇多選欄位，開啟「按單個選項分組」。同一記錄會出現在各個已選項的組中，表格和看板中的修改保持同步，整體統計按記錄去重。"
  },
  "fr": {
    "title": "Regrouper par option",
    "body": "Dans Grouper, choisissez un champ à choix multiples et activez le regroupement par option. Chaque enregistrement apparaît dans les groupes sélectionnés ; les modifications sont synchronisées et le total général ne le compte qu’une fois."
  },
  "es": {
    "title": "Agrupar por cada opción",
    "body": "En Agrupar, elija un campo de selección múltiple y active la agrupación por opción. Cada registro aparece en sus grupos seleccionados, los cambios se sincronizan y el total general lo cuenta una sola vez."
  },
  "ja": {
    "title": "選択肢ごとにグループ化",
    "body": "グループで複数選択フィールドを選び、選択肢ごとのグループ化を有効にします。同じレコードが選択した各グループに表示され、変更は同期されます。全体の集計では各レコードを1回だけ数えます。"
  },
  "ko": {
    "title": "각 옵션별로 그룹화",
    "body": "그룹에서 다중 선택 필드를 선택하고 각 옵션별 그룹화를 켜세요. 같은 레코드가 선택한 각 그룹에 표시되고 변경 사항이 동기화됩니다. 전체 합계는 각 레코드를 한 번만 계산합니다."
  },
  "ru": {
    "title": "Группировка по каждому варианту",
    "body": "Выберите поле множественного выбора и включите группировку по отдельным вариантам. Запись появляется в каждой выбранной группе, изменения синхронизируются, а общий итог учитывает каждую запись один раз."
  }
} }] },
  { version: "0.9.11", date: "2026-12-03", highlights: [{ id: "row-heights-option-deletion", icon: Table2, hero: COLLECTIONS_HERO, copy: {
  "en": {
    "title": "Row heights and option deletion",
    "body": "Choose one of four table row heights to show more text. Delete select or multi-select options directly from a cell, including the last option."
  },
  "zh-Hans": {
    "title": "四档行高与选项删除",
    "body": "表格支持低、中等、高、超高四档行高。单选和多选可直接在单元格中删除选项，也可删除最后一个选项。"
  },
  "zh-Hant": {
    "title": "四段列高與選項刪除",
    "body": "表格支援低、中等、高、超高四段列高。單選與多選可直接在儲存格中刪除選項，也可刪除最後一個選項。"
  },
  "fr": {
    "title": "Hauteur des lignes et suppression d’options",
    "body": "Choisissez parmi quatre hauteurs pour afficher plus de texte. Supprimez les options de sélection simple ou multiple depuis une cellule, y compris la dernière."
  },
  "es": {
    "title": "Altura de filas y eliminación de opciones",
    "body": "Elija entre cuatro alturas para mostrar más texto. Elimine opciones de selección única o múltiple desde una celda, incluida la última opción."
  },
  "ja": {
    "title": "4段階の行の高さと選択肢の削除",
    "body": "4段階の行の高さでより多くのテキストを表示できます。単一選択・複数選択の選択肢をセルから直接削除でき、最後の選択肢も削除できます。"
  },
  "ko": {
    "title": "네 단계 행 높이 및 옵션 삭제",
    "body": "네 가지 행 높이로 더 많은 텍스트를 표시하세요. 셀에서 단일 및 다중 선택 옵션을 직접 삭제할 수 있으며 마지막 옵션도 삭제할 수 있습니다."
  },
  "ru": {
    "title": "Высота строк и удаление вариантов",
    "body": "Четыре варианта высоты строк позволяют видеть больше текста. Удаляйте варианты одиночного и множественного выбора прямо из ячейки, включая последний вариант."
  }
} }] },
  { version: "0.9.10", date: "2026-12-03", highlights: [{ id: "cell-reminders-formula-totals", icon: Coins, hero: COLLECTIONS_HERO, copy: {
    en: { title: "Cell reminders and formula totals", body: "Set reminders on individual date cells. Numeric and currency formula results now have totals across all matching records, including related numeric values." },
    "zh-Hans": { title: "日期单元格提醒与公式求和", body: "每个日期单元格可独立设置提醒。数值和货币公式结果支持对所有匹配记录求和，也包含关联数值。" },
    "zh-Hant": { title: "日期儲存格提醒與公式求和", body: "每個日期儲存格可獨立設定提醒。數值與貨幣公式結果可對所有符合記錄求和，也包含關聯數值。" },
    fr: { title: "Rappels par cellule et totaux de formules", body: "Chaque cellule de date possède son rappel. Les résultats numériques et monétaires des formules totalisent tous les enregistrements correspondants, y compris les valeurs liées." },
    es: { title: "Recordatorios por celda y sumas de fórmulas", body: "Configure un recordatorio por celda de fecha. Las fórmulas numéricas y monetarias suman todos los registros coincidentes, incluidos los valores relacionados." },
    ja: { title: "セルごとの通知と数式の合計", body: "日付セルごとに通知を設定できます。数値・通貨の数式結果は、関連する数値も含めて一致する全レコードを集計します。" },
    ko: { title: "셀별 알림 및 수식 합계", body: "날짜 셀마다 알림을 설정하세요. 숫자 및 통화 수식 결과는 연결된 숫자 값을 포함해 일치하는 모든 레코드를 집계합니다." },
    ru: { title: "Напоминания в ячейках и суммы формул", body: "Настраивайте напоминания для отдельных ячеек даты. Числовые и денежные результаты формул суммируются по всем совпавшим записям, включая связанные значения." },
  }}] },
  {
    version: "0.9.9", date: "2026-12-02",
    highlights: [{ id: "collection-sums-reminders", icon: Coins, hero: COLLECTIONS_HERO, copy: {
      en: { title: "Table totals and date reminders", body: "Numeric and currency columns sum all matching records. Set a date column’s reminder time and time zone to notify all current table members in their inbox." },
      "zh-Hans": { title: "表格求和与日期提醒", body: "数字和货币列可统计所有匹配记录的总和。为日期列设置提醒时间和时区，到点通知所有当前有权查看表格的成员，提醒发送至收件箱。" },
      "zh-Hant": { title: "表格求和與日期提醒", body: "數字與貨幣欄可統計所有符合記錄的總和。為日期欄設定提醒時間與時區，到點通知所有目前有權檢視表格的成員，提醒傳送至收件匣。" },
      fr: { title: "Totaux et rappels de date", body: "Les colonnes numériques et de devise totalisent tous les enregistrements correspondants. Les rappels de date avertissent tous les membres autorisés dans leur boîte de réception." },
      es: { title: "Sumas y recordatorios de fecha", body: "Las columnas numéricas y monetarias suman todos los registros coincidentes. Los recordatorios de fecha avisan en la bandeja de entrada a todos los miembros con acceso." },
      ja: { title: "テーブルの合計と日付リマインダー", body: "数値と通貨の列で一致する全レコードの合計を表示します。日付列の時刻とタイムゾーンを設定すると、閲覧可能な全メンバーの受信箱へ通知します。" },
      ko: { title: "테이블 합계 및 날짜 알림", body: "숫자 및 통화 열에서 일치하는 모든 레코드의 합계를 표시합니다. 날짜 열에 시간과 시간대를 설정하여 접근 가능한 모든 멤버의 받은 편지함에 알립니다." },
      ru: { title: "Суммы и напоминания о датах", body: "Числовые и денежные столбцы суммируют все совпавшие записи. Напоминания о датах приходят во входящие всем участникам с доступом к таблице." },
    }}],
  },
  {
    version: "0.9.8", date: "2026-12-02",
    highlights: [{
      id: "collection-numbers", icon: Coins,
      hero: COLLECTIONS_HERO,
      copy: {
        "en": {
          "title": "Currency and decimal places",
          "body": "Create currency fields with two decimals, or choose decimal places for numbers and formula results. Downloads and release notes now open this fork’s releases."
        },
        "zh-Hans": {
          "title": "货币与小数位设置",
          "body": "新增货币字段，固定显示两位小数；数字和公式可设置小数位数。下载和更新日志现已指向本分支的发布。"
        },
        "zh-Hant": {
          "title": "貨幣與小數位設定",
          "body": "新增貨幣欄位，固定顯示兩位小數；數字與公式可設定小數位數。下載與更新日誌已指向本分支的發佈。"
        },
        "fr": {
          "title": "Devises et décimales",
          "body": "Créez des champs de devise à deux décimales et réglez les décimales des nombres et des formules. Les téléchargements et notes ouvrent les publications de ce fork."
        },
        "es": {
          "title": "Monedas y decimales",
          "body": "Cree campos de moneda con dos decimales y ajuste los decimales de números y fórmulas. Las descargas y notas abren las versiones de este fork."
        },
        "ja": {
          "title": "通貨と小数点以下の桁数",
          "body": "通貨フィールドは小数点以下2桁で表示し、数値と数式の桁数は設定できます。ダウンロードと更新履歴はこのフォークのリリースを開きます。"
        },
        "ko": {
          "title": "통화 및 소수 자릿수",
          "body": "통화 필드는 소수점 이하 두 자리로 표시하고 숫자와 수식의 자릿수는 설정할 수 있습니다. 다운로드와 변경 기록은 이 포크의 릴리스를 엽니다."
        },
        "ru": {
          "title": "Валюта и десятичные знаки",
          "body": "Денежные поля показывают два знака после запятой. Для чисел и формул точность настраивается. Загрузки и заметки открывают выпуски этого форка."
        }
      },
    }],
  },
  {
    version: "0.9.7", date: "2026-12-01",
    highlights: [{
      id: "collection-reciprocal", icon: Table2,
      copy: {
        "en": {
          "title": "Bidirectional table relations",
          "body": "Create a reverse field when linking tables. Add or remove a link from either side to update both tables."
        },
        "zh-Hans": {
          "title": "表格双向关联",
          "body": "创建表格关联时，可同时创建反向字段；任意一侧添加或解除关联都会同步。"
        },
        "zh-Hant": {
          "title": "表格雙向關聯",
          "body": "建立表格關聯時，可同時建立反向欄位；任一側新增或解除關聯都會同步。"
        },
        "fr": {
          "title": "Relations bidirectionnelles",
          "body": "Créez un champ inverse dans la table liée. Les ajouts et suppressions de liens se synchronisent dans les deux sens."
        },
        "es": {
          "title": "Relaciones bidireccionales",
          "body": "Cree un campo inverso en la tabla vinculada. Añadir o quitar enlaces desde cualquier lado sincroniza ambos."
        },
        "ja": {
          "title": "テーブルの双方向の関連",
          "body": "関連先に逆方向のフィールドを同時に作成できます。どちら側のリンクの追加・解除も同期します。"
        },
        "ko": {
          "title": "테이블 양방향 관계",
          "body": "연결된 테이블에 역방향 필드를 함께 만들 수 있습니다. 어느 쪽에서든 연결을 추가하거나 해제하면 동기화됩니다."
        },
        "ru": {
          "title": "Двусторонние связи таблиц",
          "body": "Создайте обратное поле в связанной таблице. Добавление и удаление связей синхронизируется с обеих сторон."
        }
      },
    }],
  },
  {
    version: "0.9.6", date: "2026-12-01",
    highlights: [{
      id: "collection-filters", icon: Table2,
      copy: {
        "en": {
          "title": "Filter relations and formulas",
          "body": "Filter by a related record or by the current result of a formula."
        },
        "zh-Hans": {
          "title": "关联与公式过滤",
          "body": "可按关联记录及公式的当前计算结果过滤。"
        },
        "zh-Hant": {
          "title": "關聯與公式篩選",
          "body": "可按關聯記錄與公式的目前計算結果篩選。"
        },
        "fr": {
          "title": "Filtrer les relations et formules",
          "body": "Filtrez selon un enregistrement lié ou le résultat actuel d’une formule."
        },
        "es": {
          "title": "Filtrar relaciones y fórmulas",
          "body": "Filtre por un registro relacionado o por el resultado actual de una fórmula."
        },
        "ja": {
          "title": "関連と数式のフィルター",
          "body": "関連レコードや数式の現在の計算結果で絞り込めます。"
        },
        "ko": {
          "title": "관계 및 수식 필터",
          "body": "연결된 레코드 또는 수식의 현재 결과로 필터링할 수 있습니다."
        },
        "ru": {
          "title": "Фильтры связей и формул",
          "body": "Фильтруйте по связанной записи или текущему результату формулы."
        }
      },
    }],
  },
  {
    version: "0.9.5", date: "2026-12-01",
    highlights: [{
      id: "collection-lookups", icon: Table2,
      copy: {
        "en": {
          "title": "Use related fields in formulas",
          "body": "Reference a field from a linked table in formulas, including lists and numeric aggregates."
        },
        "zh-Hans": {
          "title": "公式引用关联字段",
          "body": "公式可以引用关联表格的字段，支持列表结果和数值汇总。"
        },
        "zh-Hant": {
          "title": "公式引用關聯欄位",
          "body": "公式可以引用關聯表格的欄位，支援清單結果與數值彙總。"
        },
        "fr": {
          "title": "Références aux champs liés",
          "body": "Les formules peuvent lire les champs d’une table liée, avec des listes et des agrégats numériques."
        },
        "es": {
          "title": "Referencias a campos relacionados",
          "body": "Las fórmulas pueden consultar campos de otra tabla, con listas y agregados numéricos."
        },
        "ja": {
          "title": "関連フィールドの参照",
          "body": "数式から関連テーブルのフィールドを参照でき、リストや数値集計も使えます。"
        },
        "ko": {
          "title": "연결된 필드 참조",
          "body": "수식에서 연결된 테이블의 필드를 참조하고 목록과 숫자 집계를 사용할 수 있습니다."
        },
        "ru": {
          "title": "Ссылки на связанные поля",
          "body": "Формулы могут читать поля связанной таблицы, включая списки и числовые агрегаты."
        }
      },
    }],
  },
  {
    version: "0.9.4", date: "2026-11-30",
    highlights: [{
      id: "collection-groups", icon: Table2,
      copy: {
        "en": {
          "title": "Empty filters and group ordering",
          "body": "Filter empty values, expand records by default and drag groups into a saved order."
        },
        "zh-Hans": {
          "title": "空值过滤与分组排序",
          "body": "支持过滤空值，记录默认展开，分组可拖动排序并保存。"
        },
        "zh-Hant": {
          "title": "空值篩選與分組排序",
          "body": "支援篩選空值，記錄預設展開，分組可拖曳排序並儲存。"
        },
        "fr": {
          "title": "Valeurs vides et ordre des groupes",
          "body": "Filtrez les valeurs vides, développez les lignes par défaut et enregistrez l’ordre des groupes."
        },
        "es": {
          "title": "Vacíos y orden de grupos",
          "body": "Filtre valores vacíos, expanda filas de forma predeterminada y guarde el orden de los grupos."
        },
        "ja": {
          "title": "空の値とグループの順序",
          "body": "空の値を絞り込み、行を既定で展開し、グループの並び順を保存できます。"
        },
        "ko": {
          "title": "빈 값 및 그룹 순서",
          "body": "빈 값을 필터링하고 행을 기본으로 펼치며 그룹 순서를 저장할 수 있습니다."
        },
        "ru": {
          "title": "Пустые значения и порядок групп",
          "body": "Фильтруйте пустые значения, раскрывайте строки по умолчанию и сохраняйте порядок групп."
        }
      },
    }],
  },
  {
    version: "0.9.3", date: "2026-11-30",
    highlights: [{
      id: "collection-operations", icon: Table2,
      copy: {
        "en": {
          "title": "More table controls",
          "body": "Delete views, reorder rows, filter records and create select options while typing."
        },
        "zh-Hans": {
          "title": "表格操作增强",
          "body": "可删除视图、拖动行排序、过滤记录，并在输入时创建选项。"
        },
        "zh-Hant": {
          "title": "表格操作增強",
          "body": "可刪除檢視、拖曳資料列排序、篩選記錄，並在輸入時建立選項。"
        },
        "fr": {
          "title": "Commandes de table",
          "body": "Supprimez des vues, déplacez des lignes, filtrez et créez des options pendant la saisie."
        },
        "es": {
          "title": "Más controles de tabla",
          "body": "Elimine vistas, ordene filas, filtre y cree opciones mientras escribe."
        },
        "ja": {
          "title": "テーブル操作の拡充",
          "body": "ビューの削除、行の移動、フィルター、入力中の選択肢作成に対応しました。"
        },
        "ko": {
          "title": "테이블 작업 확장",
          "body": "뷰 삭제, 행 이동, 필터링 및 입력 중 선택 항목 생성을 지원합니다."
        },
        "ru": {
          "title": "Управление таблицами",
          "body": "Удаляйте представления, перемещайте строки, фильтруйте и создавайте варианты при вводе."
        }
      },
    }],
  },
];

export function highlightCopy(highlight: WhatsNewHighlight, language: string): HighlightCopy {
  return highlight.copy[language as SupportedLocale] ?? highlight.copy.en;
}
