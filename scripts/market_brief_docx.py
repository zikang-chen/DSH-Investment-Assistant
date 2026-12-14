"""Render an already researched public market brief locally. No browser, credentials, or network."""
import argparse
import json
from datetime import date
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn
from docx.shared import Mm, Pt, RGBColor


def text(value, bound):
    if not isinstance(value, str) or not value.strip() or len(value) > bound:
        raise ValueError('文字为空或超过长度限制')
    if any(ord(ch) < 32 and ch not in '\n\r\t' for ch in value):
        raise ValueError('文字包含无效控制字符')
    return value.strip()


def render(source, output):
    if source.stat().st_size > 200_000:
        raise ValueError('早报 JSON 不超过 200 KB')
    data = json.loads(source.read_text(encoding='utf-8-sig'))
    title = text(data['title'], 120)
    day = date.fromisoformat(data['date'])
    if day.isoformat() != data['date']:
        raise ValueError('报告日期须为 YYYY-MM-DD')
    sections = data['sections']
    if not isinstance(sections, list) or not 1 <= len(sections) <= 16:
        raise ValueError('请提供 1–16 个章节')
    doc = Document()
    page = doc.sections[0]
    page.page_width, page.page_height = Mm(210), Mm(297)
    page.top_margin = page.bottom_margin = Mm(19)
    page.left_margin = page.right_margin = Mm(22)
    for name, size, color in [('Normal', 11, '253042'), ('Title', 26, '17263A'), ('Heading 1', 15, '1A5162'), ('Subtitle', 10, '506174')]:
        style = doc.styles[name]
        style.font.name = 'Microsoft YaHei'
        style.element.get_or_add_rPr().rFonts.set(qn('w:eastAsia'), 'Microsoft YaHei')
        style.font.size = Pt(size)
        style.font.color.rgb = RGBColor.from_string(color)
    doc.core_properties.title = title
    doc.add_heading(title, 0)
    doc.add_paragraph(f'报告日：{day.isoformat()}（北京时间） · 各项数据时点见正文', style='Subtitle')
    expected = []
    for section in sections:
        heading = text(section['heading'], 90)
        paragraphs = section['paragraphs']
        if not isinstance(paragraphs, list) or not 1 <= len(paragraphs) <= 24:
            raise ValueError('每节请提供 1–24 段')
        doc.add_heading(heading, 1)
        expected.append(heading)
        for line in paragraphs:
            value = text(line, 2000)
            doc.add_paragraph(value)
            expected.append(value.replace('\r\n', '\n').replace('\r', '\n'))
    disclaimer = '以上内容仅供研究参考，不构成投资建议。'
    doc.add_paragraph(disclaimer, style='Subtitle')
    if output.suffix.lower() != '.docx' or output.exists():
        raise ValueError('请指定一个尚不存在的 .docx 输出文件')
    with output.open('xb') as stream:
        doc.save(stream)
    reopened = Document(output)
    paragraphs = [p.text for p in reopened.paragraphs]
    if paragraphs[0] != title or paragraphs[2:-1] != expected or paragraphs[-1] != disclaimer:
        raise RuntimeError('输出文档与输入不一致')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--input', required=True, type=Path)
    cli.add_argument('--output', required=True, type=Path)
    opts = cli.parse_args()
    render(opts.input, opts.output)
