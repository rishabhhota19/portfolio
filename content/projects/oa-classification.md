---
title: AI-Powered Osteoarthritis Classification & Reporting
summary: "Tested in a randomised controlled trial at SRM Medical College, Trichy, and deployed in production at Fortis Hospital: a knee X-ray becomes a doctor's report in under two minutes, with Kellgren–Lawrence grading at 98% accuracy and AUC. Led on OsteosConnect's founding team."
org: OsteosConnect
period: Jan 2024 – Sep 2024
tags: [Computer Vision, Medical Imaging, Segmentation, TensorFlow, AWS, EC2 H100, Lambda, API Gateway]
featured: true
order: 2
keywords: [osteoarthritis, oa, knee, x-ray, medical imaging, kellgren lawrence, kl grade, segmentation, osteophytes, sclerosis, joint space, randomised controlled trial, rct, srm trichy, srm medical college, fortis, fortis hospital, nagarbhavi, production, founding engineer, founding team, tensorflow, h100, lambda, api gateway, ec2, fda, patents, radiologist, rbknee, healthcare, classification, report]
skills: ["TensorFlow", "computer vision", "deep learning", "CNNs", "segmentation models", "X-ray annotation", "classification", "AWS (S3, Lambda, SageMaker, EC2, Bedrock)", "healthcare automation", "DICOM processing", "PyDICOM", "Python"]
---

## What it does
A doctor uploads a knee X-ray. **In under two minutes** the system grades the osteoarthritis, finds and measures every
radiological finding, writes the report and forwards it to the doctor.

## How it works
1. **Grade.** A classification model grades the X-ray on the **Kellgren–Lawrence (KL) scale** at **98% accuracy and
   AUC**.
2. **Find.** Purpose-built image segmentation models locate the radiological findings: **osteophytes, subchondral
   sclerosis and the gap between the joints** (joint-space narrowing).
3. **Double-check.** The findings are matched against the step-1 grade, so a grade the evidence doesn't support is
   caught before it reaches a doctor.
4. **Measure.** The system calculates the **length and area** of each finding.
5. **Report.** It writes the report and forwards it to the doctor, end to end in less than two minutes.

Every model was **custom-built** in-house, with patent filings and FDA approval in mind.

## Clinical trial and production
- **Clinical trial.** Tested at **SRM Medical College, Trichy** in a **randomised controlled trial** of osteoarthritis
  patients, under the supervision of **Dr. Mahesh Magadum**.
- **Against radiologists.** More than 90% concordance with radiologists; outperformed competitor RBKnee.
- **Production at Fortis.** Deployed and scaled at **Fortis Hospital, Nagarbhavi, Bengaluru**: the doctor uploads the
  X-ray, the models grade, segment and measure it on an AWS EC2 H100 cluster, Lambda functions behind API Gateway
  serve the result, and the report reaches the doctor in under two minutes.
- **Feedback loop.** He implemented a continuous feedback loop that retrains the models on doctor-validated ground truth.

## Stack
- **TensorFlow** for every model: the KL classifier and the segmentation models.
- Training and inference on **AWS EC2 with an H100 GPU cluster**.
- Serving through **AWS Lambda** functions behind **API Gateway**, with the report delivered to the doctor.

## Rishabh's role
A **founding AI engineer** on OsteosConnect's founding team, he led the clinicians and engineers who took it from the MVP to production. Earlier, as an intern, he ran EDA on DICOM images and built the
baseline classifiers (logistic regression, random forest) before the move to deep learning. Follow-on research, "OA
Classification and Reporting using Agentic AI and Deep Neural Networks", is ongoing with OsteosConnect.
