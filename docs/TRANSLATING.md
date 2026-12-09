# Translating osu!guessr

Translations live in `src/messages/`, with one TypeScript module per language. `en.ts` is the source of truth and defines the `Messages` type; every other language is typed as `PartialMessages`, so untranslated keys fall back to English.

## Adding a New Language

1. Create a new file in `src/messages/` named `[language-code].ts`
    - Use the standard two-letter language code (e.g., `fr.ts` for French)
    - Start from a copy of `en.ts`, remove the `Messages` and `PartialMessages` type exports, and keep the `PartialMessages` import so missing keys are allowed

2. Add its code and display name to `languages` in `src/i18n/locales.ts`.

3. Maintain the same structure as the English file, changing only text values. The admin Translations section reports missing and extra keys per language.

## Translation Guidelines

1. **Keep Variables**: Preserve variables in curly braces:
    - `{osu_base}` → remains as is
    - `{count}` → remains as is
    - `{points}` → remains as is

2. **Wording**: Use direct descriptions and instructions. Avoid slogans and filler.

## Testing Your Translation

1. After adding your translation file, run the development server:

    ```bash
    bun run dev
    ```

2. Switch to your language using the language selector in the UI

3. Test all pages and features to ensure translations appear correctly

## Submitting Your Translation

1. Fork the repository
2. Create a new branch: `add-[language]-translation`
3. Add your translation file
4. Submit a Pull Request with:
    - The language you're adding
    - Any notes about regional variations
    - Your osu! username (optional, for credits)
    - A translation label

## Translation Status

Currently supported languages:

- English (en)
- Turkish (tr)
- Czech (cs)
- Spanish (es)
- Polish (pl)
- Russian (ru)

## Help

1. Open an issue with the "translation" label
2. Contact the maintainers on Discord
3. Check existing translations for examples
