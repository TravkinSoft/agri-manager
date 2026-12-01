"""Prepare the Astyk 1C workbook for the global catalogue. Requires openpyxl."""
import argparse
import hashlib
import json
import re
import unicodedata
from collections import Counter
from pathlib import Path

from openpyxl import load_workbook


def normalize(value):
    return " ".join(unicodedata.normalize("NFC", value or "").casefold().split())


# Match the item being sold at the start of the catalogue label. Words later in
# a label frequently identify the assembly served by a part rather than the part.
RULES = {
    1: r"поршень|поршневая группа|коленвал|вал коленчатый|распредвал|головка блока цилиндров|вкладыши шатунные",
    2: r"ремень(?! безопасност| для крепления| стяжной| багажный)|редуктор|звездочка|шестерня|крестовина карданная|вал карданный|цепь (?:приводная|роликовая)",
    3: r"подшипник|подшипники|корпус подшипника|линейная направляющая",
    4: r"гидроцилиндр|гидромотор|гидронасос|гидрораспределитель|насос гидравлический|насос шестеренный",
    5: r"пневмоцилиндр|пневмораспределитель|пневмоклапан|компрессор воздушный",
    6: r"датчик|реле|предохранитель плавкий|фара|фонарь|лампа|стартер|генератор автомобильный|электродвигатель|кабель электрический|провод электрический|трекер gps",
    7: r"амортизатор|ступица|сайлентблок|наконечник рулевой|тяга рулевая|колодки тормозные|колодка тормозная|диск тормозной|шина (?:пневматическая|тракторная|автомобильная)",
    8: r"фильтр(?! сварочн| световой| сетевой)|фильтроэлемент|элемент фильтрующий",
    9: r"сальник|манжета|уплотнитель|пыльник|кольцо уплотнительное|прокладка (?:гбц|крышки|уплотнительная|коллектора)",
    10: r"болт|гайка|шайба|шуруп|саморез|заклепка|шплинт|винт|гвозди",
    11: r"рукав высокого давления|рвд|шланг|трубка|труба|фитинг|хомут (?:червячный|шланговый)",
    12: r"лемех|лапа|сошник|отвал плуга|диск бороны",
    13: r"дверь кабины|стекло кабины|крыло трактора|сиденье водителя|зеркало заднего вида",
    14: r"антифриз|тосол|масло (?:моторное|гидравлическое|трансмиссионное|компрессорное|индустриальное)|смазка (?:литиевая|пластичная|графитная)|жидкость тормозная",
    15: r"герметик|электроды|электрод сварочный|клей|эмаль|грунтовка|лента изоляционная|круг (?:отрезной|шлифовальный)",
}
CATEGORY_PATTERNS = [(key, re.compile(r"^(?:" + rule + r")\b")) for key, rule in RULES.items()]


def classify(label):
    subject = normalize(label).replace("ё", "е")
    for category, pattern in CATEGORY_PATTERNS:
        if pattern.search(subject):
            return category
    return None


def prepare(path):
    book = load_workbook(path, read_only=True, data_only=False)
    try:
        cells = book["Все позиции 1С"].values
        header = next(cells)
        records = list(cells)
    finally:
        book.close()
    expected = ("Строка выгрузки", "Исходное название 1С", "Название для каталога",
                "Артикул / кандидат", "Другая маркировка для сверки", "Статус артикула",
                "Штрихкод подтверждённый", "Код 1С подтверждённый", "Ед. изм. подтверждённая")
    if header[:len(expected)] != expected or [r[0] for r in records] != list(range(1, 6881)):
        raise ValueError("Лист или номера строк расходятся с согласованной ведомостью")
    explicit = {r[1:] for r in records if r[5] == "Явный артикул"}
    article_counts = Counter(normalize(r[2]) for r in explicit)
    seen_rows = {}
    seen_names = {}
    output = []
    for record in records:
        number, name, label, marking, other, status, barcode, code, unit = record[:9]
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"Пустое наименование в строке {number}")
        for value in (marking, barcode, code):
            if value is not None and not isinstance(value, str):
                raise ValueError(f"Идентификатор не является текстом в строке {number}")
        article = marking if status == "Явный артикул" else None
        identity = ("1c:" + code if code else "article:" + normalize(article) if article
                    else "text:" + hashlib.sha256(normalize(name).encode()).hexdigest())
        entry = {"n": number, "t": name, "k": identity}
        for key, value in (("a", article), ("c", marking if not article else None),
                           ("b", barcode), ("g", classify(label or name))):
            if value is not None:
                entry[key] = value
        first = seen_rows.setdefault(record[1:], number)
        if first != number:
            entry.update(ref=first, flag="repeat" if code or article or barcode else "review")
        elif article and article_counts[normalize(article)] > 1:
            entry["flag"] = "article_conflict"
        elif not code and not article and normalize(name) in seen_names:
            entry["flag"] = "name_conflict"
        seen_names.setdefault(normalize(name), number)
        output.append(entry)
    return {"source": "astyk-stem-1c", "digest": hashlib.sha256(path.read_bytes()).hexdigest(), "rows": output}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("workbook", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    args.destination.write_text(json.dumps(prepare(args.workbook), ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
