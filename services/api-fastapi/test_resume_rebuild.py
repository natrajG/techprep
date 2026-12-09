import hashlib
import hmac
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from app import auth, llm, resume_rebuild, users
from app.main import app

REBUILT_PAYLOAD = {
    "name": "Jane Doe",
    "contact": "jane@example.com | +1 555-000-1111",
    "summary": "Backend engineer with experience building REST APIs.",
    "experience": [
        {
            "title": "Backend Engineer",
            "company": "Acme Corp",
            "dates": "2021 - Present",
            "bullets": ["Reduced API latency by 35% by redesigning the caching layer"],
        }
    ],
    "education": [{"degree": "B.S. Computer Science", "institution": "State University", "dates": "2014 - 2018"}],
    "certifications": ["AWS Certified Solutions Architect"],
    "skills": ["Python", "Django", "AWS", "Docker"],
}

SAMPLE_RESUME = """Jane Doe
jane@example.com | +1 555-000-1111

Experience
Backend Engineer, Acme Corp (2021 - Present)
- Reduced latency

Education
B.S. Computer Science, State University (2014 - 2018)
"""


def _fake_chat_response(payload: dict, usage: SimpleNamespace | None = None):
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(payload)))], usage=usage
    )


def _fake_client(payload: dict | None = None, usage: SimpleNamespace | None = None):
    create = AsyncMock(return_value=_fake_chat_response(payload, usage)) if payload is not None else AsyncMock()
    return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))


class ResumeRebuildSchemaTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.db_patch = patch.object(users, "DB_PATH", Path(self.directory.name) / "users.db")
        self.db_patch.start()
        self.addCleanup(self.db_patch.stop)
        self.client_patch = patch.object(llm, "_client", None)
        self.client_patch.start()
        self.addCleanup(self.client_patch.stop)

    async def test_rewrite_validates_schema_and_preserves_content(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            result = await resume_rebuild.rewrite_resume(SAMPLE_RESUME, "", [])
        self.assertEqual(result.name, "Jane Doe")
        self.assertEqual(result.experience[0].company, "Acme Corp")

    async def test_rewrite_raises_on_invalid_json(self):
        fake = _fake_client({"unexpected": "shape that still parses as json but has wrong keys"})

        async def bad_create(*args, **kwargs):
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="not json"))])

        fake.chat.completions.create = bad_create
        with patch.object(llm, "client", return_value=fake):
            with self.assertRaises(resume_rebuild.RebuildError):
                await resume_rebuild.rewrite_resume(SAMPLE_RESUME, "", [])

    async def test_rewrite_raises_when_client_unconfigured(self):
        with patch.object(llm, "client", return_value=None):
            with self.assertRaises(resume_rebuild.RebuildError):
                await resume_rebuild.rewrite_resume(SAMPLE_RESUME, "", [])

    async def test_rewrite_passes_extra_context_into_the_prompt(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            await resume_rebuild.rewrite_resume(
                SAMPLE_RESUME, "", [], extra_context="achievements: Cut deploy time by 60%"
            )
        sent_prompt = fake.chat.completions.create.call_args.kwargs["messages"][0]["content"]
        self.assertIn("Cut deploy time by 60%", sent_prompt)

    async def test_rewrite_records_token_usage_for_the_user(self):
        fake = _fake_client(REBUILT_PAYLOAD, usage=SimpleNamespace(prompt_tokens=120, completion_tokens=45))
        with patch.object(llm, "client", return_value=fake):
            await resume_rebuild.rewrite_resume(SAMPLE_RESUME, "", [], username="tokentest")
        self.assertEqual(
            users.get_token_usage("tokentest"),
            {"prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165},
        )

    async def test_rebuild_and_score_renders_and_persists_version(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            result = await resume_rebuild.rebuild_and_score("testuser_rebuild", None, SAMPLE_RESUME, "")
        self.assertIn("version_id", result)
        self.assertIn("rebuilt_score", result)
        self.assertGreater(result["rebuilt_score"], 0)

        stored = resume_rebuild.get_version(result["version_id"], "testuser_rebuild")
        self.assertIsNotNone(stored)
        self.assertEqual(stored["rebuilt_score"], result["rebuilt_score"])

        pdf_bytes = resume_rebuild.get_version_file(result["version_id"], "testuser_rebuild", "pdf")
        self.assertTrue(pdf_bytes.startswith(b"%PDF"))
        docx_bytes = resume_rebuild.get_version_file(result["version_id"], "testuser_rebuild", "docx")
        self.assertGreater(len(docx_bytes), 0)

    async def test_rebuild_and_score_includes_changes_summary(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            result = await resume_rebuild.rebuild_and_score("testuser_changes", None, SAMPLE_RESUME, "")
        self.assertIn("changes", result)
        self.assertIn("category_deltas", result["changes"])
        self.assertIn("bullet_diffs", result["changes"])
        # The sample resume's bullet was substantially reworded/expanded, so it should surface in
        # the diff (either as "modified" against the closest original line, or "added" if the
        # rewrite diverged too far to match confidently — either way, not silently dropped).
        self.assertTrue(result["changes"]["bullet_diffs"])
        stored = resume_rebuild.get_version(result["version_id"], "testuser_changes")
        self.assertEqual(stored["changes"], result["changes"])

    async def test_jd_only_skill_requires_candidate_evidence_before_export(self):
        jd = "Python and Docker required"
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            result = await resume_rebuild.rebuild_and_score(
                "jd_candidate", None, SAMPLE_RESUME, jd, "Built a Python service")
        self.assertIn("Python", result["preview"]["skills"])
        self.assertNotIn("Docker", result["preview"]["skills"])
        pdf = resume_rebuild.get_version_file(result["version_id"], "jd_candidate", "pdf")
        text = resume_rebuild.resume_renderer.reparse_pdf_text(pdf)
        self.assertNotIn("Docker", text)
        for key, source in [("original_score", SAMPLE_RESUME), ("rebuilt_score", text)]:
            self.assertEqual(result[key], resume_rebuild.resume_builder.analyze(source, jd)["overall_score"])

    def test_category_deltas_only_reports_changed_categories(self):
        original = {"contact": {"label": "Contact information", "score": 2, "max": 5},
                    "education": {"label": "Education and certifications", "score": 10, "max": 10}}
        rebuilt = {"contact": {"label": "Contact information", "score": 5, "max": 5},
                   "education": {"label": "Education and certifications", "score": 10, "max": 10}}
        deltas = resume_rebuild._category_deltas(original, rebuilt)
        self.assertEqual(len(deltas), 1)
        self.assertEqual(deltas[0]["category"], "contact")
        self.assertEqual(deltas[0]["before"], 2)
        self.assertEqual(deltas[0]["after"], 5)

    def test_bullet_diffs_flags_new_content_as_added(self):
        diffs = resume_rebuild._bullet_diffs(
            "Experience\nBackend Engineer, Acme Corp\n- Worked on backend services",
            {"experience": [{"title": "Backend Engineer", "company": "Acme Corp",
                              "bullets": ["Completely unrelated brand new achievement text here"]}]},
        )
        self.assertEqual(len(diffs), 1)
        self.assertEqual(diffs[0]["type"], "added")
        self.assertIsNone(diffs[0]["before"])

    async def test_other_user_cannot_read_a_version(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            result = await resume_rebuild.rebuild_and_score("owner_user", None, SAMPLE_RESUME, "")
        self.assertIsNone(resume_rebuild.get_version(result["version_id"], "someone_else"))
        self.assertIsNone(resume_rebuild.get_version_file(result["version_id"], "someone_else", "pdf"))


class ResumeRebuildApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.db_patch = patch.object(users, "DB_PATH", Path(self.directory.name) / "users.db")
        self.db_patch.start()
        self.addCleanup(self.db_patch.stop)
        self.client_patch = patch.object(llm, "_client", None)
        self.client_patch.start()
        self.addCleanup(self.client_patch.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addCleanup(self.client.aclose)
        self.token = auth.issue_token("testuser_rebuild_api")
        self.headers = {"Authorization": f"Bearer {self.token}"}

    async def test_rebuild_requires_auth(self):
        res = await self.client.post("/api/v1/resume-builder/rebuild", json={"resume": SAMPLE_RESUME})
        self.assertEqual(res.status_code, 401)

    async def test_rebuild_rejects_empty_resume(self):
        res = await self.client.post(
            "/api/v1/resume-builder/rebuild", json={"resume": "  "}, headers=self.headers,
        )
        self.assertEqual(res.status_code, 400)

    async def test_rebuild_returns_502_when_llm_unconfigured(self):
        with patch.object(llm, "client", return_value=None):
            res = await self.client.post(
                "/api/v1/resume-builder/rebuild", json={"resume": SAMPLE_RESUME}, headers=self.headers,
            )
        self.assertEqual(res.status_code, 502)

    async def test_rebuild_end_to_end_and_fetch(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            res = await self.client.post(
                "/api/v1/resume-builder/rebuild", json={"resume": SAMPLE_RESUME}, headers=self.headers,
            )
        self.assertEqual(res.status_code, 200)
        version_id = res.json()["version_id"]

        get_res = await self.client.get(f"/api/v1/resume-builder/rebuild/{version_id}", headers=self.headers)
        self.assertEqual(get_res.status_code, 200)
        self.assertEqual(get_res.json()["version_id"], version_id)

    async def test_rebuild_preview_is_locked_until_paid(self):
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            res = await self.client.post(
                "/api/v1/resume-builder/rebuild", json={"resume": SAMPLE_RESUME}, headers=self.headers,
            )
        body = res.json()
        self.assertTrue(body["locked"])
        self.assertEqual(body["preview"]["contact"], "")
        self.assertEqual(body["preview"]["certifications"], [])
        self.assertEqual(body["preview"]["education"], [])
        # Only the first bullet of each job is shown; a lock notice replaces the rest.
        self.assertEqual(len(body["preview"]["experience"][0]["bullets"]), 1)
        self.assertEqual(body["target_score"], resume_rebuild.resume_builder.TARGET_SCORE)
        self.assertIsInstance(body["facts_needed"], list)
        # Score deltas (just numbers) stay visible, but bullet-level before/after text is
        # redacted to a count until paid, same gating as the rest of the rewritten content.
        self.assertEqual(body["changes"]["bullet_diffs"], [])
        self.assertIn("bullet_diff_count", body["changes"])

        get_res = await self.client.get(
            f"/api/v1/resume-builder/rebuild/{body['version_id']}", headers=self.headers,
        )
        self.assertTrue(get_res.json()["locked"])
        self.assertEqual(get_res.json()["preview"]["contact"], "")

    async def test_rebuild_preview_unlocks_after_payment(self):
        from app import resume_payment

        payer = "resume_rebuild_payer"
        payer_headers = {"Authorization": f"Bearer {auth.issue_token(payer)}"}
        fake = _fake_client(REBUILT_PAYLOAD)
        with patch.object(llm, "client", return_value=fake):
            res = await self.client.post(
                "/api/v1/resume-builder/rebuild", json={"resume": SAMPLE_RESUME}, headers=payer_headers,
            )
        version_id = res.json()["version_id"]

        payment_id = "pay_rebuildtest"
        provider_order_id = "order_rebuildtest"
        def provider_request(method, path, **kwargs):
            if method == "POST":
                return {"id": provider_order_id, "amount": kwargs["json"]["amount"], "currency": "INR"}
            return {"id": payment_id, "order_id": provider_order_id, "status": "captured",
                    "currency": "INR", "amount": resume_payment.RESUME_REBUILD_PRICE * 100}

        with patch.dict("os.environ", {"RAZORPAY_KEY_ID": "rzp_test_key", "RAZORPAY_KEY_SECRET": "test-secret"}):
            with patch.object(resume_payment, "razorpay_request", side_effect=provider_request):
                order = (await self.client.post(
                    "/api/v1/resume-builder/payment/create-order", headers=payer_headers,
                )).json()
                signature = hmac.new(
                    b"test-secret", f"{provider_order_id}|{payment_id}".encode(), hashlib.sha256,
                ).hexdigest()
                verified = await self.client.post(
                    "/api/v1/resume-builder/payment/verify",
                    json={"order_id": order["order_id"], "razorpay_payment_id": payment_id,
                          "razorpay_signature": signature},
                    headers=payer_headers,
                )
                self.assertEqual(verified.status_code, 200)

        get_res = await self.client.get(
            f"/api/v1/resume-builder/rebuild/{version_id}", headers=payer_headers,
        )
        body = get_res.json()
        self.assertFalse(body["locked"])
        self.assertEqual(body["preview"]["contact"], REBUILT_PAYLOAD["contact"])
        self.assertEqual(body["preview"]["experience"][0]["bullets"], REBUILT_PAYLOAD["experience"][0]["bullets"])


if __name__ == "__main__":
    unittest.main()
