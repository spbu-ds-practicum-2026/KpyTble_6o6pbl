# Русский словарь цензуры

Миграция `004_russian_dictionary.up.sql` адаптирует словоформы из
[denexapp/russian-bad-words](https://github.com/denexapp/russian-bad-words),
commit `6a79e8b6733de06202e377ff4876628329989367`, файлы `src/words/**/*.ts`.
Источник получен 18 декабря 2026 года. Лицензия MIT приведена ниже.

Извлечены кириллические значения словоформ, без TypeScript-кода и метаданных.
Исключены короткие неоднозначные записи `бля`, `нах`, `сук`, `еби`, `ебу`,
`хуе`, `ёба`, `ёпт`, а также короткий корень `пизд`: поиск подстрок иначе
маскировал бы, например, «рубля», «находка», «сукно», «перебить», «требуется».
Варианты с `ё` дополнены написанием через `е`; дубликаты не добавляются.
Это не полный корпус русского мата, а стартовый словарь со словоформами.

Фильтр не изменён: регистронезависимый поиск внутри слов и прежние замены
латиницы сохраняются. Ложные срабатывания всё равно возможны: «употреблять»
содержит «блять», «колебал» содержит «ебал». Это следствие согласованного
поиска подстрок, не морфологический анализ. Словоформы «сука» также могут
иметь буквальный зоологический смысл. Настройку флага хранит Room Service.

Миграция только дополняет Chat DB: существующие записи, тестовое слово
`КрутыеБобры`, старые сообщения и результаты команд не меняются. Интернет
при запуске сервиса не требуется. Down-миграция намеренно не удаляет слова:
невозможно отличить предсуществовавшие пользовательские записи от добавленных.

## MIT License (upstream)

Copyright (c) 2020 Denis Mukhametov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
