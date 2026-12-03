import { Request, Response, NextFunction } from "express";
import { validate, ValidationError } from "class-validator";
import { plainToClass } from "class-transformer";

function collectErrors(errors: ValidationError[], prefix = ""): string[] {
  const messages: string[] = [];
  for (const error of errors) {
    const field = prefix ? `${prefix}.${error.property}` : error.property;
    if (error.constraints) {
      messages.push(...Object.values(error.constraints).map((m) => `${field}: ${m}`));
    }
    if (error.children && error.children.length > 0) {
      messages.push(...collectErrors(error.children, field));
    }
  }
  return messages;
}

export function validationMiddleware<T>(type: any): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction) => {
    const dto = plainToClass(type, req.body);
    validate(dto)
      .then((errors) => {
        if (errors.length > 0) {
          const message = collectErrors(errors).join("; ");
          res.status(400).json({
            success: false,
            message: "验证失败",
            errors: message,
          });
        } else {
          next();
        }
      })
      .catch((error) => {
        res.status(500).json({
          success: false,
          message: "验证过程中发生错误",
          error: error.message,
        });
      });
  };
} 