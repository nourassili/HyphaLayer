"""Tiny PDFs for pipeline and worker tests."""

from __future__ import annotations

import io

import pikepdf
from PIL import Image


def text_pdf_bytes(text: str = "City council meeting agenda for Tuesday evening.") -> bytes:
    pdf = pikepdf.Pdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    page = pdf.pages[0]
    font = pikepdf.Dictionary(
        Type=pikepdf.Name.Font,
        Subtype=pikepdf.Name.Type1,
        BaseFont=pikepdf.Name.Helvetica,
    )
    page.Resources = pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=pdf.make_indirect(font)))
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    page.Contents = pdf.make_stream(f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET".encode())
    buf = io.BytesIO()
    pdf.save(buf)
    return buf.getvalue()


def blank_pdf_bytes() -> bytes:
    pdf = pikepdf.Pdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    buf = io.BytesIO()
    pdf.save(buf)
    return buf.getvalue()


def scan_pdf_bytes(text: str = "City council meeting agenda for Tuesday evening.") -> bytes:
    """One page whose only content is an image of text, with no extractable text layer."""
    pdf = pikepdf.Pdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    page = pdf.pages[0]
    image = Image.new("RGB", (500, 80), color=(255, 255, 255))
    from PIL import ImageDraw

    draw = ImageDraw.Draw(image)
    draw.text((8, 28), text, fill=(0, 0, 0))
    stream = pikepdf.Stream(pdf, image.tobytes())
    stream.Type = pikepdf.Name.XObject
    stream.Subtype = pikepdf.Name.Image
    stream.Width = 500
    stream.Height = 80
    stream.ColorSpace = pikepdf.Name.DeviceRGB
    stream.BitsPerComponent = 8
    page.Resources = pikepdf.Dictionary(XObject=pikepdf.Dictionary(Im1=pdf.make_indirect(stream)))
    page.Contents = pdf.make_stream(b"q 500 0 0 80 56 680 cm /Im1 Do Q")
    buf = io.BytesIO()
    pdf.save(buf)
    return buf.getvalue()


def encrypted_pdf_bytes() -> bytes:
    pdf = pikepdf.Pdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    buf = io.BytesIO()
    pdf.save(buf, encryption=pikepdf.Encryption(owner="owner", user="user"))
    return buf.getvalue()


def figure_link_pdf_bytes(
    text: str = "City council meeting agenda for Tuesday evening.",
    uri: str = "https://example.test/agenda",
) -> bytes:
    """One content image and one link with no /Contents description."""
    pdf = pikepdf.Pdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    page = pdf.pages[0]
    image = Image.new("RGB", (120, 80), color=(180, 40, 40))
    stream = pikepdf.Stream(pdf, image.tobytes())
    stream.Type = pikepdf.Name.XObject
    stream.Subtype = pikepdf.Name.Image
    stream.Width = 120
    stream.Height = 80
    stream.ColorSpace = pikepdf.Name.DeviceRGB
    stream.BitsPerComponent = 8
    font = pikepdf.Dictionary(
        Type=pikepdf.Name.Font,
        Subtype=pikepdf.Name.Type1,
        BaseFont=pikepdf.Name.Helvetica,
    )
    page.Resources = pikepdf.Dictionary(
        Font=pikepdf.Dictionary(F1=pdf.make_indirect(font)),
        XObject=pikepdf.Dictionary(Im1=pdf.make_indirect(stream)),
    )
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    page.Contents = pdf.make_stream(
        f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET q 120 0 0 80 72 600 cm /Im1 Do Q".encode()
    )
    link = pdf.make_indirect(
        pikepdf.Dictionary(
            Type=pikepdf.Name.Annot,
            Subtype=pikepdf.Name.Link,
            Rect=pikepdf.Array([72, 540, 240, 560]),
            Border=pikepdf.Array([0, 0, 0]),
            A=pikepdf.Dictionary(S=pikepdf.Name.URI, URI=uri),
        )
    )
    page.Annots = pikepdf.Array([link])
    buf = io.BytesIO()
    pdf.save(buf)
    return buf.getvalue()
